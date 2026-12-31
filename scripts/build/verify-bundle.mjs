/**
 * 部署包自检：在真正上传前验证 .cloudbase/<fn>/ 的结构、依赖自洽性、配置完整性与可加载性。
 * 复用约定：只依赖 Node 内置模块，与 build-functions.mjs 同置于 scripts/；既可作为
 * `pnpm run verify:bundle` 单独执行，也导出 verifyBundles() 供部署脚本复用同一套判据。
 * 关键约束：结构问题与依赖缺失一律判定失败并以非零码退出，不做警告放过；
 * 加载探针在临时目录执行，确保不被父级 node_modules 兜住而假阳性；
 * 严格模式要求 envId 已配置，CI 与本地自检可用 --allow-empty-env-id 放宽这一项；
 * 可选 functionNames 将校验收敛到本次部署目标，避免无关函数重复整包复制与扫描；
 * 各函数仍在独立临时目录与独立进程探针中校验，以受控并发执行并按原顺序输出。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

const projectRoot = typeof process.env['CBF_ROOT'] === 'string' && process.env['CBF_ROOT'].length > 0
    ? path.resolve(process.env['CBF_ROOT'])
    : process.cwd()
const distRoot = path.join(projectRoot, '.cloudbase')
const verifyConcurrency = 4

/** 允许随包存在的顶层条目：产物三件套 + 依赖目录 + Web 函数启动件 */
const REQUIRED_FILES = ['index.js', 'package.json', 'cloudbaserc.json']
const ALLOWED_TOP_LEVEL = new Set([...REQUIRED_FILES, 'node_modules', 'scf_bootstrap', 'server.js'])

/** 递归列出文件（相对路径），用于扫描不该进包的产物 */
function listFiles(directory, base = directory, collected = []) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const fullPath = path.join(directory, entry.name)
        if (entry.isDirectory()) {
            listFiles(fullPath, base, collected)
        } else if (entry.isFile()) {
            collected.push(path.relative(base, fullPath))
        }
    }
    return collected
}

/** 读取 JSON，解析失败直接抛出带文件名的错误 */
function readJson(filePath) {
    try {
        return JSON.parse(readFileSync(filePath, 'utf8'))
    } catch (error) {
        throw new Error(`无法解析 ${path.basename(filePath)}`, { cause: error })
    }
}

/** 异步执行 Node 子进程，返回退出码与输出 */
function runNode(args, cwd, timeoutMs) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
        let stdout = ''
        let stderr = ''
        child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk })
        child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
        const timer = setTimeout(() => {
            child.kill()
            reject(new Error(`探针超时（${String(timeoutMs)}ms）`))
        }, timeoutMs)
        child.on('error', (error) => {
            clearTimeout(timer)
            reject(error)
        })
        child.on('close', (status) => {
            clearTimeout(timer)
            resolve({ status, stdout, stderr })
        })
    })
}

/** 在隔离临时目录中加载 index.js，验证它导出 main */
async function probeLoadable(deployDirectory) {
    const tempDirectory = await mkdtemp(path.join(tmpdir(), 'cbf-fn-probe-'))
    try {
        await cp(deployDirectory, tempDirectory, { recursive: true, dereference: true })
        const probe = "const m = require('./index.js'); if (typeof m.main !== 'function') { console.error('main 不是函数'); process.exit(3) } console.log('exports=' + Object.keys(m).join(','))"
        const result = await runNode(['-e', probe], tempDirectory, 60000)
        if (result.status === 0) {
            return { ok: true, detail: result.stdout.trim() }
        }
        const stderr = result.stderr.trim().split(/\r?\n/u).find((line) => line.length > 0) ?? '未知错误'
        return { ok: false, detail: stderr }
    } finally {
        await rm(tempDirectory, { recursive: true, force: true })
    }
}

/** 对 Web 入口做语法检查：server.js 加载即启动 HTTP 服务器，不能 require，只校验语法完整性 */
async function checkSyntax(filePath) {
    const result = await runNode(['--check', filePath], undefined, 30000)
    if (result.status === 0) {
        return { ok: true, detail: '语法检查通过' }
    }
    const stderr = result.stderr.trim().split(/\r?\n/u).find((line) => line.length > 0) ?? '未知错误'
    return { ok: false, detail: stderr }
}

/** 读取函数在构建清单中声明的资产目录（缺失或旧清单返回空数组） */
function readManifestAssets(functionName) {
    const manifestPath = path.join(distRoot, 'manifest.json')
    if (!existsSync(manifestPath)) return []
    try {
        const manifest = readJson(manifestPath)
        const entry = Array.isArray(manifest.functions)
            ? manifest.functions.find((item) => item.name === functionName)
            : undefined
        return Array.isArray(entry?.assets)
            ? entry.assets.filter((name) => typeof name === 'string')
            : []
    } catch {
        return []
    }
}

/** 校验单个函数目录，返回逐项结果 */
async function verifyOne(functionName, options) {
    const deployDirectory = path.join(distRoot, functionName)
    const checks = []
    const push = (name, passed, detail) => checks.push({ name, passed, detail })
    // 资产声明可能是嵌套路径（如 public/templates），顶层白名单按首段放行
    const allowedTopLevel = new Set([
        ...ALLOWED_TOP_LEVEL,
        ...readManifestAssets(functionName).map((asset) => asset.split('/')[0] ?? asset),
    ])

    const missing = REQUIRED_FILES.filter((file) => !existsSync(path.join(deployDirectory, file)))
    push('产物三件套', missing.length === 0, missing.length === 0 ? 'index.js / package.json / cloudbaserc.json 齐全' : `缺失：${missing.join('、')}`)
    if (missing.length > 0) {
        return { functionName, checks }
    }

    const topLevel = readdirSync(deployDirectory, { withFileTypes: true }).map((entry) => entry.name)
    const unexpected = topLevel.filter((name) => !allowedTopLevel.has(name))
    push('顶层结构', unexpected.length === 0, unexpected.length === 0 ? `仅含 ${topLevel.join(' / ')}` : `多余条目：${unexpected.join('、')}`)

    const bundleText = readFileSync(path.join(deployDirectory, 'index.js'), 'utf8')
    const strayArtifacts = listFiles(deployDirectory)
        .filter((file) => !allowedTopLevel.has(file.split(path.sep)[0] ?? ''))
    push('无源码与 sourcemap 残留', strayArtifacts.length === 0, strayArtifacts.length === 0 ? '未发现多余文件' : `发现：${strayArtifacts.join('、')}`)

    const hasServerEntry = existsSync(path.join(deployDirectory, 'server.js'))
    const hasBootstrap = existsSync(path.join(deployDirectory, 'scf_bootstrap'))
    const webEntryReady = !hasServerEntry || hasBootstrap
    push(
        'Web 入口完整',
        webEntryReady,
        hasServerEntry
            ? (hasBootstrap ? 'server.js + scf_bootstrap 齐备' : '有 server.js 但缺 scf_bootstrap，Web 函数无法启动')
            : '未启用 Web 入口（仅事件调用）',
    )

    const manifest = readJson(path.join(deployDirectory, 'package.json'))
    const hasDevDependencies = manifest['devDependencies'] !== undefined
    push('manifest 纯生产', !hasDevDependencies, hasDevDependencies ? '仍包含 devDependencies' : '仅含 dependencies')
    // 期望依赖取自 cloudsdkone：SDK 已独立为 workspace 包并 owning 运行时依赖，
    // 产物 manifest 由构建脚本按该 manifest 生成；根工程仅以 workspace:* 引用，不能作为期望值。
    const rootRequire = createRequire(path.join(projectRoot, 'package.json'))
    const sdkManifest = readJson(rootRequire.resolve('cloudsdkone/package.json'))
    const expectedDependencies = Object.keys(sdkManifest['dependencies'] ?? {}).sort()
    const actualDependencies = Object.keys(manifest['dependencies'] ?? {}).sort()
    const dependenciesAligned = JSON.stringify(expectedDependencies) === JSON.stringify(actualDependencies)
    push('依赖声明与 SDK 包一致', dependenciesAligned, dependenciesAligned ? expectedDependencies.join('、') : `期望 ${expectedDependencies.join('、')}，实际 ${actualDependencies.join('、')}`)

    const cloudbaseConfig = readJson(path.join(deployDirectory, 'cloudbaserc.json'))
    const functionEntry = Array.isArray(cloudbaseConfig.functions) ? cloudbaseConfig.functions[0] : undefined
    const handlerMatched = functionEntry !== undefined && functionEntry['name'] === functionName && functionEntry['handler'] === 'index.main'
    push('函数名与 handler', handlerMatched, handlerMatched ? `${functionName} → index.main` : '配置与目录名或 handler 不一致')
    const installDependency = functionEntry?.['installDependency']
    push('关闭云端安装依赖', installDependency === false, `installDependency=${String(installDependency)}（Node 22+ 必须为 false）`)
    const ignoreRules = Array.isArray(functionEntry?.['ignore']) ? functionEntry['ignore'] : []
    const nodeModulesIgnored = ignoreRules.some((rule) => String(rule).includes('node_modules'))
    push('node_modules 未被 ignore', !nodeModulesIgnored, nodeModulesIgnored ? `ignore 含 ${ignoreRules.join('、')}` : `ignore=${ignoreRules.join('、') || '空'}`)

    const hasConfigEnvVariables = functionEntry?.['envVariables'] !== undefined
    push('配置未走 envVariables', !hasConfigEnvVariables, hasConfigEnvVariables ? 'cloudbaserc.json 含 envVariables，CLI 部署会报保留变量错误' : '配置已注入产物 banner')
    const hasUnresolvedTemplate = bundleText.includes('{{env.')
    push('环境变量无模板残留', !hasUnresolvedTemplate, hasUnresolvedTemplate ? '产物含未展开的 {{env.*}} 模板' : '产物配置均已展开')

    const requiredEnvKeys = ['CLOUDBASE_REGION', 'CLOUDBASE_ENV_ID', 'CLOUDBASE_APIKEY', 'CLOUDBASE_MASTER_KEY']
    const emptyEnvKeys = requiredEnvKeys.filter((key) => new RegExp(`process\\.env\\["${key}"\\]="";`, 'u').test(bundleText))
    push('必填环境变量非空', emptyEnvKeys.length === 0, emptyEnvKeys.length === 0 ? '注入值均非空' : `空值注入：${emptyEnvKeys.join('、')}`)

    const envId = typeof cloudbaseConfig.envId === 'string' ? cloudbaseConfig.envId : ''
    const envIdReady = envId !== '' && !envId.startsWith('{{')
    push(
        'envId 已配置',
        envIdReady || options.allowEmptyEnvId,
        envIdReady ? '已填写' : options.allowEmptyEnvId ? '未填写（本次按 --allow-empty-env-id 放行，禁止用于部署）' : '未填写，部署会指向空环境',
    )

    const requiredExternals = ['@cloudbase/js-sdk'].filter((pkg) => bundleText.includes(`require("${pkg}")`))
    if (requiredExternals.length > 0) {
        const missingPackages = requiredExternals.filter((pkg) => !existsSync(path.join(deployDirectory, 'node_modules', pkg, 'package.json')))
        push('外部依赖随包携带', missingPackages.length === 0, missingPackages.length === 0 ? requiredExternals.join('、') : `缺少：${missingPackages.join('、')}`)
    } else {
        push('外部依赖随包携带', true, '产物无外部依赖，无需 node_modules')
    }

    const indexProbe = await probeLoadable(deployDirectory)
    push('隔离目录可加载', indexProbe.ok, indexProbe.detail)
    if (hasServerEntry) {
        const serverSyntax = await checkSyntax(path.join(deployDirectory, 'server.js'))
        push('Web 入口语法完整', serverSyntax.ok, serverSyntax.detail)
    }

    const bundlePath = path.join(deployDirectory, 'index.js')
    const bundleBytes = statSync(bundlePath).size
    const gzipBytes = gzipSync(readFileSync(bundlePath), { level: 9 }).length
    const modulesDirectory = path.join(deployDirectory, 'node_modules')
    const modulesBytes = existsSync(modulesDirectory) ? measure(modulesDirectory) : 0
    push('体积', true, `index.js ${(bundleBytes / 1024).toFixed(1)} KiB，gzip ${(gzipBytes / 1024).toFixed(1)} KiB，node_modules ${(modulesBytes / 1024 / 1024).toFixed(2)} MiB`)

    return { functionName, checks }
}

/** 递归统计目录字节数 */
function measure(directory) {
    let total = 0
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const fullPath = path.join(directory, entry.name)
        total += entry.isDirectory() ? measure(fullPath) : statSync(fullPath).size
    }
    return total
}

/**
 * 校验全部产物；返回是否存在失败项。
 * 供部署脚本在 spawn CLI 之前调用，避免把坏包推上云端。
 */
export async function verifyBundles(options = {}) {
    const { allowEmptyEnvId = false, functionNames: requestedNames, log = console.log } = options
    if (!existsSync(distRoot)) {
        console.error('[verify] dist/ 不存在，请先执行 build')
        return { passed: false, failed: 1, functions: [] }
    }
    const functionNames = requestedNames === undefined
        ? readdirSync(distRoot, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && entry.name !== 'cloudruns')
            .map((entry) => entry.name)
            .sort()
        : [...requestedNames].sort()
    if (functionNames.length === 0) {
        console.error('[verify] dist/ 下没有函数目录，请先执行 build')
        return { passed: false, failed: 1, functions: [] }
    }

    const verified = new Array(functionNames.length)
    let cursor = 0
    const runWorker = async () => {
        while (cursor < functionNames.length) {
            const index = cursor
            cursor += 1
            const name = functionNames[index]
            verified[index] = { name, checks: (await verifyOne(name, { allowEmptyEnvId })).checks }
        }
    }
    await Promise.all(Array.from({ length: Math.min(verifyConcurrency, functionNames.length) }, () => runWorker()))

    let failed = 0
    for (const entry of verified) {
        log(`\n[verify] ${entry.name}`)
        for (const check of entry.checks) {
            log(`  ${check.passed ? '✔' : '✖'} ${check.name}：${check.detail}`)
        }
        const localFailures = entry.checks.filter((check) => !check.passed).length
        failed += localFailures
        log(`  ${localFailures === 0 ? '通过' : `失败 ${localFailures} 项`}`)
    }
    log(`\n[verify] 汇总：${functionNames.length} 个函数，失败 ${failed} 项`)
    return { passed: failed === 0, failed, functions: verified }
}

/** 作为脚本直接执行时输出结果并设置退出码 */
const isMainModule = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url
if (isMainModule) {
    const allowEmptyEnvId = process.argv.includes('--allow-empty-env-id')
    process.exitCode = (await verifyBundles({ allowEmptyEnvId })).passed ? 0 : 1
}
