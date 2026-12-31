/**
 * CloudBase 云函数统一构建脚本：遍历框架包、基座与业务函数根下含 index.ts 的函数，
 * 用 esbuild 产出 Node 24 CJS 单文件，并按「自包含」模式生成独立部署目录。
 *
 * 布局：.cloudbase/<fn>/index.js + package.json + cloudbaserc.json + node_modules/（仅外部依赖函数）。
 * 产物按生产标准压缩（esbuild minify + keepNames），并现场计算 gzip 体积用于评估（不落盘）。
 * 依赖策略：Node 22+ 运行时不再支持云端安装依赖（CLI 3.9 帮助明示 installDependency 会被忽略），
 * 因此构建期必须把生产依赖 dereference 后打进包内，并把 installDependency 固定为 false。
 *
 * 复用约定：依赖闭包、目录治理与环境解析分别落在 scripts/build/lib/ 下，
 * 本文件只保留「扫描函数 → 构建 → 写配置」主流程，便于单测与复用。
 * 关键约束：包内函数按 .env 的 CLOUDBASE_FUNCTIONS 白名单选择（required 始终构建），
 * 消费端函数按基座根（projectRoot/cloudbaseone/cloudfunctions）与业务根（projectRoot/cloudfunctions）双目录扫描，
 * 基座仓自身与旧布局回落根 cloudfunctions/，与包内或双根之间同名即报错；
 * 当框架包与消费端指向同一目录（本仓库自构建）时只按框架包处理，避免同一批目录被判为同名冲突；
 * 构建结果标注每个函数的 framework/base/business 来源并写入 .cloudbase/manifest.json，供 deploy 选择默认部署目标；
 * 传入 only 时走增量构建：只重建目标函数目录，保留其余产物与来源记录，根 cloudbaserc.json 仍覆盖全部可构建函数；
 * 独立产物目录以并发度 3 构建，共享依赖缓存按目录串行初始化一次后并发硬链接复用；
 * 产物统一落在消费端 .cloudbase/；
 * .env 与依赖清单以消费方项目根为基准（CBF_ROOT 优先，否则 cwd）；
 * SDK 因 createRequire(import.meta.url) 无法内联，保持 external，
 * 由依赖闭包补依赖树；配置出现未展开的 {{env.*}} 模板即判定构建失败；同名依赖解析到不同真实路径直接失败；
 * 配置一律以 process.env 赋值注入产物 banner，cloudbaserc.json 不带 envVariables
 * （CLI 3.9.5 经该字段部署会触发平台保留环境变量校验），真实密钥只在 .env 与产物中，不进版本库。
 */
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import {
    collectDependencyClosure, computeDeployHash, materializeDependencies, measureGzip,
    pruneUnreachableDependencies, traceReachableFiles,
} from './lib/dependencies.mjs'
import { removeDirectory, resetDistDirectory } from './lib/dist-utils.mjs'
import {
    buildFunctionEnvVariables,
    buildRootConfig,
    createEnvExpander,
    findMissingRequiredKeys,
    loadEnvFile,
} from './lib/env-config.mjs'
import { loadFunctionConfig } from './lib/function-config.mjs'
import { collectConsumerFunctions } from './lib/function-roots.mjs'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
/** Web 函数启动实现：直接指向框架自身源码，不依赖消费仓的本地相对路径转发 */
const serverHttpEntry = path.join(packageRoot, 'packages/runtime/src/middleware/http/server')
const projectRoot = typeof process.env['CBF_ROOT'] === 'string' && process.env['CBF_ROOT'].length > 0
    ? path.resolve(process.env['CBF_ROOT'])
    : process.cwd()
const functionsRoot = path.join(packageRoot, 'cloudfunctions')
const distRoot = path.join(projectRoot, '.cloudbase')
const configPath = path.join(distRoot, 'cloudbaserc.json')

/** 若依赖本机 require，消费方项目 package.json 作为解析基点 */
const rootRequire = createRequire(path.join(projectRoot, 'package.json'))

/** 不打进 bundle、由 node_modules 承载的运行时依赖：与下方 esbuild external 保持一致 */
const externalPackages = ['@cloudbase/js-sdk']

/** 所有函数共用的运行参数默认值；函数可在 function.config.ts 覆盖 timeout / memorySize / runtime */
const functionDefaults = {
    timeout: 60,
    // cbf（function_v2）底座仅支持 1024 / 2048 / 3072；GitHub 官方 toolkit 文档确认默认 1024
    memorySize: 1024,
    runtime: 'Nodejs24.11',
    // Node 22+ 不支持云端安装依赖，依赖随包上传，此开关必须为 false
    installDependency: false,
    // 只排除 sourcemap：node_modules 必须随包上传，不能再被 ignore 掉
    ignore: ['*.map'],
}

/** Web 函数启动脚本：构建期生成，源码不再手工维护（9000 端口为平台约定） */
const SCF_BOOTSTRAP = `#!/bin/bash
# CloudBase Web 函数启动脚本：必须监听 9000 端口（平台约定，不接受其他值）。
# set -euo pipefail 让启动失败立即非零退出，避免「进程活着但服务不可用」；
# exec 让 node 取代 shell 成为主进程，SIGTERM 可直达，日志批量刷出才有机会完成。
set -euo pipefail

export PORT=9000
export NODE_ENV=production

cd "$(dirname "$0")"
exec node server.js
`

/**
 * 执行一次完整构建。
 * @param {{ silent?: boolean, only?: readonly string[] | null }} options silent 为 true 时进度写 stderr，
 * only 为增量构建的目标函数名列表，省略或 null 时全量重建
 * @returns {Promise<{ manifestHash: string, functions: Array<{ name: string }> }>}
 */
export async function buildAll({ silent = false, only = null } = {}) {
const log = silent ? (...args) => console.error(...args) : console.log

const envValues = loadEnvFile(path.join(projectRoot, '.env'))
const expandEnv = createEnvExpander(envValues)

/** 具名函数：下划线或点开头的目录视为不部署草稿，不参与构建 */
function collectFunctionDirs(root) {
    if (!existsSync(root)) {
        return []
    }
    return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
        .map((entry) => ({ name: entry.name, dir: path.join(root, entry.name) }))
        .filter((item) => existsSync(path.join(item.dir, 'index.ts')))
}

const frameworkFunctions = collectFunctionDirs(functionsRoot)
// 框架包自身函数根不参与消费端扫描，避免本仓库自构建时同名目录被判为冲突
const consumerFunctions = collectConsumerFunctions(projectRoot, [functionsRoot])

/** 同名冲突直接中止，避免框架、基座与业务产物互相覆盖 */
const frameworkNames = new Set(frameworkFunctions.map((item) => item.name))
const conflicts = consumerFunctions
    .map((item) => item.name)
    .filter((name) => frameworkNames.has(name))
if (conflicts.length > 0) {
    throw new Error(`[build] 函数名冲突：${conflicts.join('、')} 同时存在于框架包与消费端函数目录，请改名后重试`)
}
const consumerNames = new Set()
const duplicateConsumerNames = new Set()
for (const item of consumerFunctions) {
    if (consumerNames.has(item.name)) duplicateConsumerNames.add(item.name)
    consumerNames.add(item.name)
}
if (duplicateConsumerNames.size > 0) {
    throw new Error(`[build] 函数名冲突：${[...duplicateConsumerNames].join('、')} 同时存在于基座与业务函数目录，请改名后重试`)
}

/** required 始终构建；optional 必须在 CLOUDBASE_FUNCTIONS 白名单中 */
const selectedNames = new Set(
    (envValues['CLOUDBASE_FUNCTIONS'] ?? '')
        .split(',')
        .map((name) => name.trim())
        .filter((name) => name.length > 0),
)
// 配置即代码：先加载全部函数配置，筛选、构建循环与根配置都以此为准（缺失或非法即中止）
const allFunctionConfigs = new Map(
    [...frameworkFunctions, ...consumerFunctions].map((item) => [item.name, loadFunctionConfig(item.dir, item.name)]),
)
const frameworkSelected = frameworkFunctions.filter((item) => {
    const config = allFunctionConfigs.get(item.name)
    return config.sync === 'required' || selectedNames.has(item.name)
})
const functionDirs = [...frameworkSelected, ...consumerFunctions].map((item) => item.dir)

if (functionDirs.length === 0) {
    throw new Error('未找到可构建的函数：框架包应至少含 required 函数，消费端可在基座或业务 cloudfunctions/ 中新建函数')
}

const functionNames = functionDirs.map((dir) => path.basename(dir))
const functionConfigs = new Map(functionNames.map((name) => [name, allFunctionConfigs.get(name)]))
const functionDirByName = new Map(functionDirs.map((dir) => [path.basename(dir), dir]))
const functionSources = new Map([
    ...frameworkSelected.map((item) => [item.name, 'framework']),
    ...consumerFunctions.map((item) => [item.name, item.source]),
])
const manifestPath = path.join(distRoot, 'manifest.json')
const buildNames = only === null ? functionNames : [...new Set(only)]
if (only !== null) {
    const unknown = buildNames.filter((name) => !functionNames.includes(name))
    if (unknown.length > 0) {
        throw new Error(`[build] --only 指定的函数未找到源码：${unknown.join('、')}（可构建：${functionNames.join('、')}）`)
    }
}
const isIncremental = only !== null

/** 逐函数产物体积：供 CLI 体积报告与基线对比（gzip 字节数为准，原始体积随 minify 版本漂移） */
const builtFunctions = []

// 最小 manifest：devDependencies 不上传，生产依赖随包内 node_modules 提供。
// 运行时依赖取自 cloudsdkone 包：SDK 已独立为 workspace 包并owning @cloudbase/js-sdk 与 pg，
// 框架根仅以 workspace:* 引用它，该协议不能写进云函数产物。
const sdkManifestPath = rootRequire.resolve('cloudsdkone/package.json')
const sdkManifest = JSON.parse(readFileSync(sdkManifestPath, 'utf8'))
const runtimeDependencies = sdkManifest.dependencies ?? {}
const manifestTextOf = (name) => `${JSON.stringify({ name, private: true, dependencies: runtimeDependencies }, null, 4)}\n`
const manifestHash = createHash('sha256').update(manifestTextOf('runtime')).digest('hex').slice(0, 8)
const sharedDepsRoot = path.join(projectRoot, 'node_modules', '.cache', 'cbf-deps')

const expandedEnvId = expandEnv('{{env.CLOUDBASE_ENV_ID}}')
const missingRequiredKeys = findMissingRequiredKeys(envValues)
if (missingRequiredKeys.length > 0) {
    throw new Error(`[build] .env 必填项为空：${missingRequiredKeys.join('、')}；请补齐后重试`)
}

if (isIncremental) {
    if (!existsSync(manifestPath)) {
        throw new Error('[build] 增量构建未找到 .cloudbase/manifest.json，请先执行 build')
    }
} else {
    resetDistDirectory(projectRoot, distRoot)
}

const buildConcurrency = 3
const buildOne = async (functionName) => {
    const deployDir = path.join(distRoot, functionName)
    if (isIncremental) {
        removeDirectory(deployDir)
    }
    mkdirSync(deployDir, { recursive: true })
    const bundlePath = path.join(deployDir, 'index.js')

    // 配置即代码：timeout / memorySize / runtime / triggers / envKeys 全部来自函数目录
    const functionConfig = functionConfigs.get(functionName)
    const allEnvKeys = [...functionConfig.envKeys, ...functionConfig.optionalEnvKeys]
    const envTemplate = Object.fromEntries(allEnvKeys.map((key) => [key, `{{env.${key}}}`]))
    // 必填键展开必须完整：残留模板会把字面量带进产物，导致函数启动即配置非法；
    // 可选键未配置时跳过注入，函数内走缺省值
    const { values: expandedEnvVariables, unresolvedKeys, skippedKeys } = buildFunctionEnvVariables(
        envTemplate,
        allEnvKeys,
        expandEnv,
        functionConfig.optionalEnvKeys,
    )
    if (unresolvedKeys.length > 0) {
        throw new Error(
            `[build] ${functionName}/ 存在未展开的环境变量模板：${unresolvedKeys.join('、')}；请在 .env 中补齐后重试`,
        )
    }
    if (skippedKeys.length > 0) {
        log(`[build] ${functionName}/ 可选环境变量未配置，已跳过注入：${skippedKeys.join('、')}`)
    }

    // CLI 3.9.5 通过 cloudbaserc.json 的 envVariables 部署会触发平台「保留环境变量不可修改」错误，
    // 故配置改由构建期以 process.env 赋值注入产物；cloudbaserc.json 不再声明 envVariables。
    const envInjection = Object.entries(expandedEnvVariables)
        .map(([key, value]) => `process.env[${JSON.stringify(key)}]=${JSON.stringify(value)};`)
        .join('')
    const bundleBanner = `/* runtime-manifest:${manifestHash} */\n${envInjection}\n`

    await build({
        absWorkingDir: functionDirByName.get(functionName),
        entryPoints: ['index.ts'],
        outfile: bundlePath,
        bundle: true,
        platform: 'node',
        target: 'node24',
        format: 'cjs',
        sourcemap: false,
        // 生产包压缩：keepNames 保留函数与类名，云端堆栈与日志仍可定位到具体实现
        minify: true,
        keepNames: true,
        legalComments: 'none',
        external: externalPackages,
        banner: { js: bundleBanner },
        logLevel: 'info',
    })
    const indexGzip = measureGzip(bundlePath)

    // Web 函数形态：由 function.config.ts 的 http 触发生成 server 入口与启动脚本，源码不再手写
    const serverBundlePath = path.join(deployDir, 'server.js')
    let serverGzip = null
    if (functionConfig.isWeb) {
        await build({
            stdin: {
                contents: [
                    "import { main } from './index'",
                    `import { startHttpServer } from ${JSON.stringify(serverHttpEntry)}`,
                    '',
                    'startHttpServer(main)',
                    '',
                ].join('\n'),
                resolveDir: functionDirByName.get(functionName),
                sourcefile: 'server.ts',
                loader: 'ts',
            },
            outfile: serverBundlePath,
            bundle: true,
            platform: 'node',
            target: 'node24',
            format: 'cjs',
            sourcemap: false,
            // Web 入口同样压缩，keepNames 保留函数与类名
            minify: true,
            keepNames: true,
            legalComments: 'none',
            external: externalPackages,
            banner: { js: bundleBanner },
            logLevel: 'info',
        })
        const bootstrapFile = path.join(deployDir, 'scf_bootstrap')
        writeFileSync(bootstrapFile, SCF_BOOTSTRAP, { mode: 0o755 })
        chmodSync(bootstrapFile, 0o755)
        serverGzip = measureGzip(serverBundlePath)
    }

    // 声明的资产目录随产物部署：相对项目根整体拷贝到产物同名相对路径（支持嵌套目录），运行时经 process.cwd() 直读
    const assetDirs = functionConfig.assets ?? []
    for (const assetDir of assetDirs) {
        const assetSource = path.join(projectRoot, assetDir)
        if (!existsSync(assetSource)) {
            throw new Error(`[build] ${functionName}/ 声明的资产目录不存在：${assetDir}`)
        }
        const assetTarget = path.join(deployDir, assetDir)
        mkdirSync(path.dirname(assetTarget), { recursive: true })
        cpSync(assetSource, assetTarget, { recursive: true })
    }

    // 依赖随包上传：只注入产物里真正 require 到的外部包，health 这类无外部依赖的函数保持轻量
    const bundleText = [bundlePath, serverBundlePath]
        .filter((file) => existsSync(file))
        .map((file) => readFileSync(file, 'utf8'))
        .join('\n')
    const requiredExternals = externalPackages.filter((pkg) => bundleText.includes(`require("${pkg}")`))
    let dependencySummary = '无外部依赖'
    if (requiredExternals.length > 0) {
        const { resolved, skipped } = collectDependencyClosure(requiredExternals, rootRequire)
        if (skipped.length > 0) {
            throw new Error(`[build] ${functionName}/ 无法解析依赖：${skipped.join('、')}；缺包只会在运行时暴露，构建中止`)
        }
        const pruned = pruneUnreachableDependencies(resolved, bundleText)
        const reachableFiles = traceReachableFiles(pruned.resolved, bundleText)
        const fileDigest = [...reachableFiles.entries()]
            .map(([name, files]) => `${name}:${files === null ? '*' : [...files].sort().join('|')}`)
            .sort()
            .join(';')
        const depsKey = createHash('sha256').update(`${manifestHash}|${fileDigest}`).digest('hex').slice(0, 12)
        const { bytes, count, linked, copied } = await materializeDependencies(
            pruned.resolved,
            path.join(deployDir, 'node_modules'),
            path.join(sharedDepsRoot, depsKey),
            reachableFiles,
        )
        dependencySummary = `${count} 个包 / ${(bytes / 1024 / 1024).toFixed(2)} MiB（剔除未引用 ${pruned.removed.length} 个；硬链接 ${linked} / 复制 ${copied}）`
    }

    writeFileSync(path.join(deployDir, 'package.json'), manifestTextOf(`${functionName}-deploy`))
    writeFileSync(
        path.join(deployDir, 'cloudbaserc.json'),
        `${JSON.stringify({
            envId: expandedEnvId,
            functionRoot: '.',
            functions: [{
                name: functionName,
                handler: 'index.main',
                ...functionDefaults,
                timeout: functionConfig.timeout,
                memorySize: functionConfig.memorySize,
                runtime: functionConfig.runtime,
            }],
        }, null, 4)}\n`,
    )
    const gzipSummary = serverGzip === null
        ? `gzip ${(indexGzip.gzBytes / 1024).toFixed(1)} KiB`
        : `gzip index ${(indexGzip.gzBytes / 1024).toFixed(1)} KiB / server ${(serverGzip.gzBytes / 1024).toFixed(1)} KiB`
    return {
        name: functionName,
        source: functionSources.get(functionName),
        hash: await computeDeployHash(deployDir),
        assets: assetDirs,
        indexBytes: indexGzip.rawBytes,
        indexGzipBytes: indexGzip.gzBytes,
        serverBytes: serverGzip === null ? null : serverGzip.rawBytes,
        serverGzipBytes: serverGzip === null ? null : serverGzip.gzBytes,
        summary: `[build] ${functionName}/ 完成（index.js ${(indexGzip.rawBytes / 1024).toFixed(1)} KiB，${gzipSummary}，依赖 ${dependencySummary}，manifest ${manifestHash}）`,
    }
}

const built = new Array(buildNames.length)
let cursor = 0
const runWorker = async () => {
    while (cursor < buildNames.length) {
        const index = cursor
        cursor += 1
        built[index] = await buildOne(buildNames[index])
    }
}
await Promise.all(Array.from({ length: Math.min(buildConcurrency, buildNames.length) }, () => runWorker()))
for (const item of built) {
    log(item.summary)
    builtFunctions.push({
        name: item.name,
        source: item.source,
        hash: item.hash,
        assets: item.assets,
        indexBytes: item.indexBytes,
        indexGzipBytes: item.indexGzipBytes,
        serverBytes: item.serverBytes,
        serverGzipBytes: item.serverGzipBytes,
    })
}

// 根目录 cloudbaserc.json：只声明函数清单与运行参数，供部署与工具读取。
// 各 Web 函数的网关路径由首次部署的 `--httpFn --path` 自动创建，不在此重复声明；
// 根配置不承载 envVariables：展开值会把真实主密钥带进版本库，模板又会被声明式部署当作字面量，
// 环境变量统一由 .cloudbase/<函数名>/cloudbaserc.json（构建期展开、不入版本库）提供。
const config = buildRootConfig({
    envId: expandedEnvId,
    functionConfigs: [...functionConfigs.values()],
    functionDefaults,
})
writeFileSync(configPath, `${JSON.stringify(config, null, 4)}\n`, 'utf8')
log(`[build] cloudbaserc.json 已生成，包含 ${functionNames.length} 个函数`)

// 部署清单：与产物同批生成，供 deploy 按来源选择默认目标（不写入 cloudbaserc.json 避免影响平台 CLI）；
// 增量构建时合并已有来源记录，使未重建函数的来源不丢失。
const existingSources = isIncremental ? JSON.parse(readFileSync(manifestPath, 'utf8')).functions : []
const sourcesByName = new Map(existingSources.map((item) => [item.name, item.source]))
const hashesByName = new Map(existingSources.map((item) => [item.name, item.hash]))
const assetsByName = new Map(existingSources.map((item) => [item.name, item.assets ?? []]))
for (const item of builtFunctions) {
    sourcesByName.set(item.name, item.source)
    hashesByName.set(item.name, item.hash)
    assetsByName.set(item.name, item.assets)
}
const manifestFunctions = functionNames
    .filter((name) => sourcesByName.has(name))
    .map((name) => ({ name, source: sourcesByName.get(name), hash: hashesByName.get(name) ?? '', assets: assetsByName.get(name) ?? [] }))
writeFileSync(manifestPath, `${JSON.stringify({ functions: manifestFunctions }, null, 4)}\n`, 'utf8')

return {
    manifestHash,
    functions: builtFunctions,
}
}

// 直接执行（node scripts/build/build-functions.mjs）时保持原行为；被 CLI import 时不自动运行
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await buildAll()
}

