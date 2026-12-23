/**
 * 部署脚本目标选择与路由对齐测试：以 dry-run 子进程验证范围与互斥，并校验路由跳过条件。
 * 复用约定：在临时产物目录执行 deploy-functions.mjs，不触发真实云端调用与构建。
 * 关键约束：--skip-verify 用于隔离目标选择断言；框架内建函数默认不进入部署列表；
 * 只有 WEB_SCF + $LATEST + 透传 + 上游同名同时满足时才跳过路由校正。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const DEPLOY_SCRIPT = fileURLToPath(new URL('../../scripts/deploy/deploy-functions.mjs', import.meta.url))
const require = createRequire(import.meta.url)
const { isRouteAligned } = require('../../scripts/deploy/lib/route-align.mjs') as {
    isRouteAligned: (route: Record<string, unknown> | undefined, name: string) => boolean
}
const deployState = require('../../scripts/deploy/lib/deploy-state.mjs') as {
    isFunctionUnchanged: (
        hash: string,
        record: { hash: string, modTime: string } | undefined,
        forceDeploy: boolean,
        remoteModTime: string | null,
    ) => boolean
    readDeployState: (statePath: string, envId: string) => Record<string, { hash: string, modTime: string }>
    writeDeployState: (statePath: string, envId: string, name: string, hash: string, modTime: string) => void
}
let projectDir: string

/** 生成最小产物布局：manifest 声明来源，函数目录含 cloudbaserc.json */
function prepareFixtures(): void {
    const distRoot = path.join(projectDir, '.cloudbase')
    mkdirSync(distRoot, { recursive: true })
    writeFileSync(path.join(distRoot, 'cloudbaserc.json'), JSON.stringify({ envId: 'test-env', functions: [] }))
    writeFileSync(path.join(distRoot, 'manifest.json'), JSON.stringify({
        functions: [
            { name: 'health', source: 'framework' },
            { name: 'auth', source: 'consumer' },
            { name: 'content', source: 'consumer' },
        ],
    }))
    for (const name of ['health', 'auth', 'content']) {
        const dir = path.join(distRoot, name)
        mkdirSync(dir, { recursive: true })
        writeFileSync(path.join(dir, 'cloudbaserc.json'), '{}')
    }
}

/** 在临时工程内执行部署脚本，返回退出码与输出 */
function runDeploy(argv: readonly string[]): { status: number | null; stdout: string; stderr: string } {
    const env = { ...process.env }
    delete env['CBF_ROOT']
    const result = spawnSync(process.execPath, [DEPLOY_SCRIPT, ...argv], {
        cwd: projectDir,
        encoding: 'utf8',
        env,
    })
    return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

beforeEach(() => {
    projectDir = mkdtempSync(path.join(tmpdir(), 'cbf-deploy-'))
    prepareFixtures()
})

afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true })
})

describe('deploy-functions 目标选择', () => {
    it('默认只部署消费端函数，排除框架内建 health', () => {
        const result = runDeploy(['--dry-run', '--skip-verify'])
        expect(result.status).toBe(0)
        expect(result.stdout).toContain('目标函数（2）：auth、content')
        expect(result.stdout).not.toContain('[health]')
    })

    it('--all 包含框架内建函数', () => {
        const result = runDeploy(['--dry-run', '--skip-verify', '--all'])
        expect(result.status).toBe(0)
        expect(result.stdout).toContain('目标函数（3）：auth、content、health')
    })

    it('--only 精确选择指定函数', () => {
        const result = runDeploy(['--dry-run', '--skip-verify', '--only', 'health,auth'])
        expect(result.status).toBe(0)
        expect(result.stdout).toContain('目标函数（2）：auth、health')
    })

    it('--only 指定未构建产物时报错', () => {
        const result = runDeploy(['--dry-run', '--skip-verify', '--only', 'missing'])
        expect(result.status).not.toBe(0)
        expect(result.stderr).toContain('--only 指定的函数未找到对应产物')
    })

    it('--all 与 --only 互斥', () => {
        const result = runDeploy(['--dry-run', '--skip-verify', '--all', '--only', 'auth'])
        expect(result.status).not.toBe(0)
        expect(result.stderr).toContain('--all 与 --only 不能同时使用')
    })

    it('缺少 manifest 时要求重新 build，不猜测部署范围', () => {
        rmSync(path.join(projectDir, '.cloudbase', 'manifest.json'))
        const result = runDeploy(['--dry-run', '--skip-verify'])
        expect(result.status).not.toBe(0)
        expect(result.stderr).toContain('未找到 .cloudbase/manifest.json')
    })
})

describe('isRouteAligned', () => {
    const aligned = {
        UpstreamResourceType: 'WEB_SCF',
        UpstreamResourceName: 'health',
        UpstreamResourceVersion: '$LATEST',
        EnablePathTransmission: true,
    }

    it('四项均符合时判定已对齐', () => {
        expect(isRouteAligned(aligned, 'health')).toBe(true)
    })

    it('缺少路由或任一字段不符时判定需校正', () => {
        expect(isRouteAligned(undefined, 'health')).toBe(false)
        expect(isRouteAligned({ ...aligned, EnablePathTransmission: false }, 'health')).toBe(false)
        expect(isRouteAligned({ ...aligned, UpstreamResourceType: 'SCF' }, 'health')).toBe(false)
        expect(isRouteAligned(aligned, 'auth')).toBe(false)
    })
})

describe('deployState', () => {
    it('摘要与云端 ModTime 均一致且未强制时跳过，其余情况上传', () => {
        const record = { hash: 'abc', modTime: '2026-12-23 22:00:00' }
        expect(deployState.isFunctionUnchanged('abc', record, false, '2026-12-23 22:00:00')).toBe(true)
        expect(deployState.isFunctionUnchanged('abc', record, false, '2026-12-23 23:00:00')).toBe(false)
        expect(deployState.isFunctionUnchanged('abc', record, false, null)).toBe(false)
        expect(deployState.isFunctionUnchanged('def', record, false, '2026-12-23 22:00:00')).toBe(false)
        expect(deployState.isFunctionUnchanged('', record, false, '2026-12-23 22:00:00')).toBe(false)
        expect(deployState.isFunctionUnchanged('abc', record, true, '2026-12-23 22:00:00')).toBe(false)
    })

    it('按环境隔离读写部署摘要与 ModTime', () => {
        const base = mkdtempSync(path.join(tmpdir(), 'cbf-state-'))
        try {
            const statePath = path.join(base, 'state.json')
            deployState.writeDeployState(statePath, 'env-a', 'health', 'hash-1', 'time-1')
            deployState.writeDeployState(statePath, 'env-b', 'health', 'hash-2', 'time-2')
            expect(deployState.readDeployState(statePath, 'env-a')).toEqual({ health: { hash: 'hash-1', modTime: 'time-1' } })
            expect(deployState.readDeployState(statePath, 'env-b')).toEqual({ health: { hash: 'hash-2', modTime: 'time-2' } })
            expect(deployState.readDeployState(statePath, 'env-c')).toEqual({})
        } finally {
            rmSync(base, { recursive: true, force: true })
        }
    })
})
