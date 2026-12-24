/**
 * 构建脚本测试：覆盖环境变量解析、模板展开、必填键校验、废弃键判定与依赖可达性剪枝。
 * 复用约定：被测模块是 scripts/build/lib 下的 ESM .mjs 纯函数，不读真实 .env、不调用 CLI；
 * 用 createRequire 加载避免 TS 对无声明 .mjs 的静态解析报错。
 * 关键约束：空串与纯空白必须视为未配置并保留模板，必填键任一为空即被 findMissingRequiredKeys 捕获；
 * 依赖剪枝只剔除无静态引用且无动态 require 的包，防止运行时缺包。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

type EnvConfig = {
    buildFunctionEnvVariables: (
        template: Record<string, string>,
        allowList: readonly string[] | undefined,
        expand: (value: string) => string,
        optionalKeys?: readonly string[],
    ) => { values: Record<string, string>, unresolvedKeys: string[], skippedKeys: string[] }
    createEnvExpander: (values: Record<string, string>) => (value: string) => string
    findMissingRequiredKeys: (values: Record<string, string>) => string[]
    parseEnvValue: (raw: string) => string
}

type Dependencies = {
    computeDeployHash: (deployDir: string) => Promise<string>
    materializeDependencies: (
        resolved: Map<string, { root: string, version: string }>,
        targetDirectory: string,
        cacheDirectory?: string | null,
        reachableFiles?: Map<string, Set<string> | null> | null,
    ) => Promise<{ bytes: number, count: number, linked?: number, copied?: number }>
    pruneUnreachableDependencies: (
        resolved: Map<string, { root: string, version: string }>,
        entryText: string,
    ) => { resolved: Map<string, { root: string, version: string }>, removed: string[] }
    traceReachableFiles: (
        resolved: Map<string, { root: string, version: string }>,
        entryText: string,
    ) => Map<string, Set<string> | null>
}

const require = createRequire(import.meta.url)
const envConfig = require('../../scripts/build/lib/env-config.mjs') as EnvConfig
const deps = require('../../scripts/build/lib/dependencies.mjs') as Dependencies

describe('parseEnvValue', () => {
    it('去掉成对引号', () => {
        expect(envConfig.parseEnvValue('  "ap-shanghai"  ')).toBe('ap-shanghai')
        expect(envConfig.parseEnvValue("'secret'")).toBe('secret')
    })

    it('截断行内注释', () => {
        expect(envConfig.parseEnvValue('value # comment')).toBe('value')
    })

    it('保留不带注释的裸值', () => {
        expect(envConfig.parseEnvValue('plain-value')).toBe('plain-value')
    })
})

describe('createEnvExpander', () => {
    const expand = envConfig.createEnvExpander({
        CLOUDBASE_REGION: 'ap-shanghai',
        CLOUDBASE_APIKEY: '',
        CLOUDBASE_ENV_ID: '   ',
    })

    it('已配置值正确展开', () => {
        expect(expand('{{env.CLOUDBASE_REGION}}')).toBe('ap-shanghai')
    })

    it('空串视为未配置并保留模板', () => {
        expect(expand('{{env.CLOUDBASE_APIKEY}}')).toBe('{{env.CLOUDBASE_APIKEY}}')
    })

    it('纯空白视为未配置并保留模板', () => {
        expect(expand('{{env.CLOUDBASE_ENV_ID}}')).toBe('{{env.CLOUDBASE_ENV_ID}}')
    })

    it('未声明的键保留模板', () => {
        expect(expand('{{env.UNKNOWN}}')).toBe('{{env.UNKNOWN}}')
    })
})

describe('findMissingRequiredKeys', () => {
    const complete = {
        CLOUDBASE_REGION: 'ap-shanghai',
        CLOUDBASE_ENV_ID: 'env-1',
        CLOUDBASE_APIKEY: 'key',
        CLOUDBASE_MASTER_KEY: 'master',
    }

    it('全部必填键非空时返回空数组', () => {
        expect(envConfig.findMissingRequiredKeys(complete)).toEqual([])
    })

    it('空串与空白键被识别为缺失', () => {
        expect(envConfig.findMissingRequiredKeys({ ...complete, CLOUDBASE_APIKEY: '', CLOUDBASE_ENV_ID: '  ' }))
            .toEqual(['CLOUDBASE_ENV_ID', 'CLOUDBASE_APIKEY'])
    })
})

describe('buildFunctionEnvVariables', () => {
    const expand = envConfig.createEnvExpander({ CLOUDBASE_APIKEY: 'key', CLOUDBASE_MASTER_KEY: '' })
    const template = {
        CLOUDBASE_APIKEY: '{{env.CLOUDBASE_APIKEY}}',
        CLOUDBASE_MASTER_KEY: '{{env.CLOUDBASE_MASTER_KEY}}',
    }

    it('按白名单裁剪', () => {
        const { values } = envConfig.buildFunctionEnvVariables(template, ['CLOUDBASE_APIKEY'], expand)
        expect(values).toEqual({ CLOUDBASE_APIKEY: 'key' })
    })

    it('报告未解析的模板键', () => {
        const { unresolvedKeys } = envConfig.buildFunctionEnvVariables(template, undefined, expand)
        expect(unresolvedKeys).toEqual(['CLOUDBASE_MASTER_KEY'])
    })

    it('可选键未配置时跳过注入且不计入未解析', () => {
        const { values, unresolvedKeys, skippedKeys } = envConfig.buildFunctionEnvVariables(
            template,
            undefined,
            expand,
            ['CLOUDBASE_MASTER_KEY'],
        )
        expect(values).toEqual({ CLOUDBASE_APIKEY: 'key' })
        expect(unresolvedKeys).toEqual([])
        expect(skippedKeys).toEqual(['CLOUDBASE_MASTER_KEY'])
    })

    it('可选键已配置时正常注入', () => {
        const configured = envConfig.createEnvExpander({
            CLOUDBASE_APIKEY: 'key',
            CLOUDBASE_MASTER_KEY: 'master',
        })
        const { values, skippedKeys } = envConfig.buildFunctionEnvVariables(
            template,
            undefined,
            configured,
            ['CLOUDBASE_MASTER_KEY'],
        )
        expect(values).toEqual({ CLOUDBASE_APIKEY: 'key', CLOUDBASE_MASTER_KEY: 'master' })
        expect(skippedKeys).toEqual([])
    })

    it('必填键即使列在可选集合外仍报未解析', () => {
        const { unresolvedKeys, skippedKeys } = envConfig.buildFunctionEnvVariables(
            template,
            undefined,
            expand,
            ['CLOUDBASE_APIKEY'],
        )
        expect(unresolvedKeys).toEqual(['CLOUDBASE_MASTER_KEY'])
        expect(skippedKeys).toEqual([])
    })
})

/** 在临时目录下构造最小包，用于依赖可达性剪枝测试 */
function makePackage(
    base: string,
    name: string,
    files: Record<string, string>,
    dependencies: Record<string, string> = {},
): string {
    const root = path.join(base, 'node_modules', name)
    mkdirSync(root, { recursive: true })
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, version: '1.0.0', dependencies }))
    for (const [relative, content] of Object.entries(files)) {
        const target = path.join(root, relative)
        mkdirSync(path.dirname(target), { recursive: true })
        writeFileSync(target, content)
    }
    return root
}

describe('pruneUnreachableDependencies', () => {
    it('只保留产物与依赖包内实际 require 可达的包', () => {
        const base = mkdtempSync(path.join(tmpdir(), 'cbf-deps-'))
        try {
            const resolved = new Map([
                ['root-pkg', { root: makePackage(base, 'root-pkg', { 'index.js': 'require("used-pkg")' }, {
                    'used-pkg': '1.0.0',
                    'unused-pkg': '1.0.0',
                }), version: '1.0.0' }],
                ['used-pkg', { root: makePackage(base, 'used-pkg', { 'index.js': 'module.exports = 1' }), version: '1.0.0' }],
                ['unused-pkg', { root: makePackage(base, 'unused-pkg', { 'index.js': 'module.exports = 2' }), version: '1.0.0' }],
            ])
            const result = deps.pruneUnreachableDependencies(resolved, 'require("root-pkg")')
            expect([...result.resolved.keys()].sort()).toEqual(['root-pkg', 'used-pkg'])
            expect(result.removed).toEqual(['unused-pkg'])
            expect(resolved.size).toBe(3)
        } finally {
            rmSync(base, { recursive: true, force: true })
        }
    })

    it('包内存在动态 require 时保留其全部声明依赖', () => {
        const base = mkdtempSync(path.join(tmpdir(), 'cbf-deps-'))
        try {
            const resolved = new Map([
                ['root-pkg', { root: makePackage(base, 'root-pkg', { 'index.js': 'require(name)' }, {
                    'dynamic-pkg': '1.0.0',
                }), version: '1.0.0' }],
                ['dynamic-pkg', { root: makePackage(base, 'dynamic-pkg', { 'index.js': 'module.exports = 1' }), version: '1.0.0' }],
            ])
            const result = deps.pruneUnreachableDependencies(resolved, 'require("root-pkg")')
            expect([...result.resolved.keys()].sort()).toEqual(['dynamic-pkg', 'root-pkg'])
            expect(result.removed).toEqual([])
        } finally {
            rmSync(base, { recursive: true, force: true })
        }
    })
})

describe('materializeDependencies 共享缓存', () => {
    it('同一缓存以硬链接复用到多个函数目录且内容完整', async () => {
        const base = mkdtempSync(path.join(tmpdir(), 'cbf-cache-'))
        try {
            const root = makePackage(base, 'cached-pkg', { 'index.js': 'module.exports = 1' })
            const resolved = new Map([['cached-pkg', { root, version: '1.0.0' }]])
            const cache = path.join(base, 'cache')
            const first = await deps.materializeDependencies(resolved, path.join(base, 'fn1', 'node_modules'), cache)
            const second = await deps.materializeDependencies(resolved, path.join(base, 'fn2', 'node_modules'), cache)
            expect(first.linked).toBe(2)
            expect(second.linked).toBe(2)
            expect(readFileSync(path.join(base, 'fn2', 'node_modules', 'cached-pkg', 'index.js'), 'utf8')).toBe('module.exports = 1')
        } finally {
            rmSync(base, { recursive: true, force: true })
        }
    })
})

describe('traceReachableFiles', () => {
    it('仅追踪静态 require 可达文件，排除未加载入口', () => {
        const base = mkdtempSync(path.join(tmpdir(), 'cbf-trace-'))
        try {
            const root = makePackage(base, 'pkg-a', {
                'index.js': 'require("./used.js")',
                'used.js': 'module.exports = 1',
                'unused.js': 'module.exports = 2',
            })
            const result = deps.traceReachableFiles(
                new Map([['pkg-a', { root, version: '1.0.0' }]]),
                'require("pkg-a")',
            )
            expect([...(result.get('pkg-a') ?? [])].sort()).toEqual(['index.js', 'package.json', 'used.js'])
        } finally {
            rmSync(base, { recursive: true, force: true })
        }
    })

    it('包内存在动态 require 时返回 null 以保留整包', () => {
        const base = mkdtempSync(path.join(tmpdir(), 'cbf-trace-'))
        try {
            const root = makePackage(base, 'pkg-a', { 'index.js': 'require(dynamicName)' })
            const result = deps.traceReachableFiles(
                new Map([['pkg-a', { root, version: '1.0.0' }]]),
                'require("pkg-a")',
            )
            expect(result.get('pkg-a')).toBeNull()
        } finally {
            rmSync(base, { recursive: true, force: true })
        }
    })
})

describe('computeDeployHash', () => {
    it('内容不变时摘要稳定，内容变化时摘要改变', async () => {
        const base = mkdtempSync(path.join(tmpdir(), 'cbf-hash-'))
        try {
            const dir = path.join(base, 'fn')
            mkdirSync(dir, { recursive: true })
            writeFileSync(path.join(dir, 'index.js'), 'exports.main = () => 1')
            const first = await deps.computeDeployHash(dir)
            expect(await deps.computeDeployHash(dir)).toBe(first)
            writeFileSync(path.join(dir, 'index.js'), 'exports.main = () => 2')
            expect(await deps.computeDeployHash(dir)).not.toBe(first)
        } finally {
            rmSync(base, { recursive: true, force: true })
        }
    })
})

describe('prepare-env 废弃键判定', () => {
    const PREPARE_ENV_SCRIPT = fileURLToPath(new URL('../../scripts/build/prepare-env.mjs', import.meta.url))

    it('合并消费方项目模板，不误报项目在用键，仍提示真正废弃键', () => {
        const projectDir = mkdtempSync(path.join(tmpdir(), 'cbf-env-'))
        try {
            writeFileSync(path.join(projectDir, '.env.example'), 'AUTH_SESSION_KEY=\nVITE_PUBLISHABLE_KEY=\n')
            writeFileSync(
                path.join(projectDir, '.env'),
                'CLOUDBASE_ENV_ID=test-env\nAUTH_SESSION_KEY=existing\nLEGACY_UNUSED_KEY=1\n',
            )
            const result = spawnSync(process.execPath, [PREPARE_ENV_SCRIPT], {
                cwd: projectDir,
                encoding: 'utf8',
                env: { ...process.env, CBF_ROOT: projectDir },
            })
            expect(result.status).toBe(0)
            expect(result.stderr).not.toContain('AUTH_SESSION_KEY')
            expect(result.stderr).toContain('LEGACY_UNUSED_KEY')
            expect(readFileSync(path.join(projectDir, '.env'), 'utf8')).not.toContain('VITE_PUBLISHABLE_KEY')
        } finally {
            rmSync(projectDir, { recursive: true, force: true })
        }
    })
})
