/**
 * 云函数部署脚本：自检通过后逐个进入 .cloudbase/<fn>/ 执行 fn deploy --dir . --force，
 * 部署后对 Event 函数同步定时触发器（fn detail 静默查询 + fn trigger delete/create 对齐）。
 * 复用约定：prepare-env 与 build 之后调用；包自检复用 verify-bundle.mjs 的同一套判据；
 * CLI 用 require.resolve('@cloudbase/cli') 定位，规避 Windows npx shim；
 * 定时触发器差异计算与命令执行复用 deploy/lib/timer-triggers 的纯函数。
 * 关键约束：同名函数用 --force 覆盖部署，不删除旧函数与路由——上传或路由校正失败时旧服务继续可用；
 * 显式传 --install-dependency false，查询与路由命令显式带 -e envId（fn 命令不支持该参数，
 * 环境由 cwd 下 cloudbaserc.json 提供），所有 CLI 调用设超时避免挂起；
 * 自检仅覆盖本次目标且不通过时不上传任何函数；Web 函数始终传 --httpFn，--path 仅在路由不存在时传；
 * 网关路由表一次查询并跨函数复用，已符合 WEB_SCF + $LATEST + 透传的路由直接跳过 edit 校正；
 * 定时触发器期望取自根 cloudbaserc.json 的 triggers，只管理 timer 类型；fn detail 输出含环境变量，
 * 查询必须静默执行且原文不得打印或落日志；触发器同步失败计入该函数结果但不中断其余函数；
 * 默认按 .cloudbase/manifest.json 的来源只部署消费端函数，--all 含框架内建函数，
 * --only <a,b> 只部署指定函数用于分批上线；未匹配到任何产物时直接报错，不做静默降级；
 * 默认全量部署核对产物摘要与云端 ModTime，二者均与上次成功部署一致时跳过，--only 与 --force 强制上传；
 * 全部跳过时直接返回，仅对待上传函数定向自检；不同名函数以受控并发 3 上传，输出按函数成组打印、汇总按名称排序。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyBundles } from '../build/verify-bundle.mjs'
import { isFunctionUnchanged, readDeployState, writeDeployState } from './lib/deploy-state.mjs'
import { isRouteAligned } from './lib/route-align.mjs'
import { applyTimerTriggerDiff, parseDetailTimerTriggers, readTimerTriggerPlans } from './lib/timer-triggers.mjs'

const require = createRequire(import.meta.url)
const projectRoot = typeof process.env['CBF_ROOT'] === 'string' && process.env['CBF_ROOT'].length > 0
    ? path.resolve(process.env['CBF_ROOT'])
    : process.cwd()
const distRoot = path.join(projectRoot, '.cloudbase')
const rootConfigPath = path.join(distRoot, 'cloudbaserc.json')
const manifestPath = path.join(distRoot, 'manifest.json')
const deployStatePath = path.join(projectRoot, 'node_modules', '.cache', 'cbf-deploy-state.json')
const cliTimeoutMs = 300000
const gatewayDomain = '*'
const deployConcurrency = 5

/** 定位 tcb CLI：优先项目本地依赖，回退 npm 全局安装（Windows 下不走 .cmd shim） */
function resolveCliEntry() {
    try {
        return require.resolve('@cloudbase/cli/bin/tcb')
    } catch {
        const globalRoot = process.env['AppData'] === undefined ? null : path.join(process.env['AppData'], 'npm', 'node_modules')
        if (globalRoot !== null) {
            const candidate = path.join(globalRoot, '@cloudbase', 'cli', 'bin', 'tcb')
            if (existsSync(candidate)) {
                return candidate
            }
        }
        throw new Error('未找到 @cloudbase/cli：请全局安装 tcb 或在 package.json 添加该依赖')
    }
}

/**
 * 异步执行 tcb 子命令：显式环境、超时与超时诊断；silent 用于隐藏详情与路由表输出；
 * label 非空时缓冲输出到进程结束再成组打印，避免并发日志交织。
 * @returns {Promise<{ status: number | null, stdout: string, stderr: string }>}
 */
function runCliAsync(cliEntry, args, cwd, input, silent = false, label = null) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [cliEntry, ...args], {
            cwd,
            env: { ...process.env },
            stdio: ['pipe', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk })
        child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
        const timer = setTimeout(() => {
            child.kill()
            reject(new Error(`[deploy] CLI 超时（${cliTimeoutMs}ms）：tcb ${args.join(' ')}`))
        }, cliTimeoutMs)
        child.on('error', (error) => {
            clearTimeout(timer)
            reject(error)
        })
        child.on('close', (status) => {
            clearTimeout(timer)
            if (!silent) {
                if (label === null) {
                    process.stdout.write(stdout)
                    process.stderr.write(stderr)
                } else {
                    const output = `${stdout}${stderr}`.trimEnd()
                    if (output.length > 0) {
                        process.stdout.write(`\n[${label}] ${args.join(' ')}\n${output}\n`)
                    }
                }
            }
            resolve({ status, stdout, stderr })
        })
        child.stdin.end(input ?? '')
    })
}

/** 列出已构建的函数目录：以 cloudbaserc.json 作为产物就绪标志 */
function listDeployTargets() {
    return readdirSync(distRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(path.join(distRoot, entry.name, 'cloudbaserc.json')))
        .map((entry) => entry.name)
}

/** 读取根配置的环境 ID：网关路由查询必须显式指定 -e，不能依赖 CLI 当前选中环境 */
function readEnvId() {
    const config = JSON.parse(readFileSync(rootConfigPath, 'utf8'))
    const envId = config?.envId
    if (typeof envId !== 'string' || envId === '' || envId.startsWith('{{')) {
        throw new Error('[deploy] 根配置 envId 未展开，请先执行 build')
    }
    return envId
}

/** 读取根配置中的定时触发器期望：按函数名索引，无 triggers 的函数为空数组 */
function readTriggerPlans() {
    const config = JSON.parse(readFileSync(rootConfigPath, 'utf8'))
    return readTimerTriggerPlans(config)
}

/** 静默查询云端函数 ModTime，用于校验本地部署记录是否与云端一致 */
async function readFunctionModTime(cliEntry, name, envId) {
    const cwd = path.join(distRoot, name)
    const result = await runCliAsync(cliEntry, ['fn', 'detail', name, '-e', envId, '--json'], cwd, undefined, true)
    if (result.status !== 0) return null
    try {
        const modTime = JSON.parse(result.stdout)?.data?.ModTime
        return typeof modTime === 'string' && modTime.length > 0 ? modTime : null
    } catch {
        return null
    }
}

/** 查询函数当前绑定的 timer 触发器：fn detail --json 解析，详情原文只读不打印 */
async function listTimerTriggers(cliEntry, functionName, envId) {
    const cwd = path.join(distRoot, functionName)
    const result = await runCliAsync(cliEntry, ['fn', 'detail', functionName, '-e', envId, '--json'], cwd, undefined, true)
    if (result.status !== 0) {
        throw new Error(`[deploy] 查询函数 ${functionName} 详情失败（exit ${String(result.status)}），无法同步定时触发器`)
    }
    let detail
    try {
        detail = JSON.parse(result.stdout)
    } catch {
        throw new Error(`[deploy] 函数 ${functionName} 详情不是合法 JSON，无法同步定时触发器`)
    }
    return parseDetailTimerTriggers(detail, functionName)
}

/** 同步单个函数的定时触发器：查询现状后按期望创建/删除，异常由调用方隔离到该函数 */
async function syncTimerTriggers(functionName, expected, cliEntry, envId) {
    const cwd = path.join(distRoot, functionName)
    const existing = await listTimerTriggers(cliEntry, functionName, envId)
    return applyTimerTriggerDiff({
        functionName,
        envId,
        existing,
        expected,
        run: async (args) => (await runCliAsync(cliEntry, args, cwd, undefined, false, functionName)).status === 0,
    })
}

/** 查询网关路由表：按路径索引完整路由对象，静默执行避免整表 JSON 刷屏 */
async function listGatewayRoutes(cliEntry, envId) {
    const result = await runCliAsync(cliEntry, ['routes', 'list', '-e', envId, '--json'], projectRoot, undefined, true)
    if (result.status !== 0) {
        throw new Error(`[deploy] 查询网关路由失败：${(result.stderr ?? result.stdout ?? '').trim()}`)
    }
    const payload = JSON.parse(result.stdout)
    const routes = new Map()
    for (const domain of payload?.data?.Domains ?? []) {
        for (const route of domain?.Routes ?? []) {
            if (typeof route?.Path === 'string') {
                routes.set(route.Path, route)
            }
        }
    }
    return routes
}

/**
 * 校正单个 Web 路由：复用部署前查询的路由快照，已符合目标则跳过 edit，否则存在则 edit、不存在才 add。
 * fn deploy --path 会以 SCF 类型自动建路由，而通配域名 * 的 routes add 会被云端拒绝，
 * 因此优先走 edit 校正已由部署命令创建的路由；补建成功后同步更新快照供后续函数复用。
 */
async function syncWebRoute(name, cliEntry, envId, gatewayRoutes) {
    const routePath = `/${name}`
    const existing = gatewayRoutes.get(routePath)
    if (isRouteAligned(existing, name)) {
        return { ok: true, action: '保持' }
    }
    const routeExists = existing !== undefined
    const data = JSON.stringify({
        domain: gatewayDomain,
        routes: [{
            path: routePath,
            upstreamResourceType: 'WEB_SCF',
            upstreamResourceName: name,
            upstreamResourceVersion: '$LATEST',
            enablePathTransmission: true,
        }],
    })
    const action = routeExists ? 'edit' : 'add'
    const result = await runCliAsync(cliEntry, ['routes', action, '-e', envId, '-d', data, '--json'], projectRoot, 'Y\n', false, name)
    if (result.status === 0 && !routeExists) {
        gatewayRoutes.set(routePath, {
            Path: routePath,
            UpstreamResourceType: 'WEB_SCF',
            UpstreamResourceName: name,
            UpstreamResourceVersion: '$LATEST',
            EnablePathTransmission: true,
        })
    }
    return result.status === 0 ? { ok: true, action: routeExists ? '校正' : '补建' } : { ok: false, action: routeExists ? '校正' : '补建' }
}

/**
 * 按产物摘要与云端 ModTime 计算跳过集合，仅对变更函数定向自检、并发上传并汇总。
 * 单点失败不中断其余函数；同名函数始终 --force 覆盖，不删除旧函数与路由。
 */
async function deployAll(functionNames, cliEntry, envId, hashesByName, forceDeploy, skipVerify, isDryRun) {
    const triggerPlans = readTriggerPlans()
    const deployedRecords = readDeployState(deployStatePath, envId)
    const printSummary = (results) => {
        console.log('\n===== 部署结果汇总 =====')
        for (const result of results) {
            const label = result.skipped
                ? '未变更，跳过'
                : result.status === 0
                    ? '成功'
                    : result.exitCode === 0
                        ? '触发器同步失败'
                        : `失败（exit ${String(result.exitCode)}）`
            const routeLabel = result.routeStatus === null
                ? ''
                : `，路由${result.routeStatus.action}${result.routeStatus.ok ? '✔' : '✖'}`
            const triggerLabel = result.triggerStatus === null
                ? ''
                : `，触发器同步${result.triggerStatus.ok ? '✔' : '✖'}（新建 ${String(result.triggerStatus.created.length)} / 删除 ${String(result.triggerStatus.deleted.length)} / 保留 ${String(result.triggerStatus.kept.length)}）`
            console.log(`${result.status === 0 ? '✔' : '✖'} ${result.name}: ${label}${routeLabel}${triggerLabel}`)
        }
        if (results.some((result) => result.status !== 0)) {
            process.exitCode = 1
        }
    }
    if (isDryRun) {
        const hint = forceDeploy ? '' : '（按本地部署记录预计跳过未变更函数，实际执行将核对云端 ModTime）'
        console.log(`\n[dry-run] 将要执行的部署命令（未上传任何文件）${hint}`)
        for (const name of functionNames) {
            const hash = hashesByName.get(name) ?? ''
            const expectedSkip = !forceDeploy && hash !== '' && deployedRecords[name]?.hash === hash
            const cwd = path.join(distRoot, name)
            const isWebBundle = existsSync(path.join(cwd, 'scf_bootstrap'))
            const args = ['fn', 'deploy', name, '--dir', '.', '--force', '--install-dependency', 'false', '--yes']
            if (isWebBundle) args.push('--httpFn', '--path', `/${name}`)
            console.log(`  ${expectedSkip ? '[预计跳过] ' : ''}[${name}] tcb ${args.join(' ')}`)
            if (isWebBundle) {
                console.log('           路由已存在时省略 --path，避免路径占用报错')
            }
            console.log(`           cwd = .cloudbase/${name}（${isWebBundle ? 'Web 函数' : 'Event 函数'}）`)
            if (!isWebBundle) {
                const triggerPlan = triggerPlans.get(name) ?? []
                if (triggerPlan.length === 0) {
                    console.log('           定时触发器：无（部署时会清理云端多余的 timer 触发器）')
                } else {
                    for (const trigger of triggerPlan) {
                        console.log(`           定时触发器：${trigger.name} → ${trigger.schedule}`)
                        console.log(`           tcb fn trigger create ${name} --trigger-name ${trigger.name} --cron "${trigger.schedule}" -e <envId>`)
                    }
                }
            }
        }
        console.log('[dry-run] 预演完成；实际部署请去掉 --dry-run')
        return
    }

    // 仅对本地摘要命中的函数核对云端 ModTime，云端被外部改写时重新上传
    const candidates = forceDeploy ? [] : functionNames.filter((name) => {
        const hash = hashesByName.get(name) ?? ''
        return hash !== '' && deployedRecords[name]?.hash === hash
    })
    const modTimes = new Map()
    const [gatewayRoutes] = await Promise.all([
        listGatewayRoutes(cliEntry, envId),
        ...candidates.map(async (name) => {
            modTimes.set(name, await readFunctionModTime(cliEntry, name, envId))
        }),
    ])
    const skippedNames = new Set(candidates.filter((name) => isFunctionUnchanged(
        hashesByName.get(name) ?? '', deployedRecords[name], forceDeploy, modTimes.get(name) ?? null,
    )))
    const pending = functionNames.filter((name) => !skippedNames.has(name))
    const results = new Array(functionNames.length)
    for (const name of skippedNames) {
        results[functionNames.indexOf(name)] = { name, exitCode: 0, status: 0, skipped: true, routeStatus: null, triggerStatus: null }
    }
    console.log(`\n[deploy] 未变更跳过 ${String(skippedNames.size)} 个，待部署 ${String(pending.length)} 个（已核对云端 ModTime）`)
    if (pending.length === 0) {
        printSummary(results)
        return
    }
    if (!skipVerify && !(await verifyBundles({ functionNames: pending })).passed) {
        console.error('\n[deploy] 部署包自检未通过，已中止部署：未上传任何函数')
        process.exitCode = 1
        return
    }

    const deployOne = async (name) => {
        const hash = hashesByName.get(name) ?? ''
        const cwd = path.join(distRoot, name)
        const isWebBundle = existsSync(path.join(cwd, 'scf_bootstrap'))
        const routePath = `/${name}`
        const routeExists = gatewayRoutes.has(routePath)

        // fn deploy 无 -e 参数，环境由 cwd 下 .cloudbase/<fn>/cloudbaserc.json 提供；
        // 路由已存在时不能传 --path，否则 CLI 创建路由会报路径占用
        const args = ['fn', 'deploy', name, '--dir', '.', '--force', '--install-dependency', 'false', '--yes']
        if (isWebBundle) {
            args.push('--httpFn')
            if (!routeExists) {
                args.push('--path', routePath)
            }
        }
        const result = await runCliAsync(cliEntry, args, cwd, undefined, false, name)

        let routeStatus = null
        if (result.status === 0 && isWebBundle) {
            routeStatus = await syncWebRoute(name, cliEntry, envId, gatewayRoutes)
        }
        let triggerStatus = null
        if (result.status === 0 && !isWebBundle) {
            try {
                triggerStatus = await syncTimerTriggers(name, triggerPlans.get(name) ?? [], cliEntry, envId)
            } catch (error) {
                console.error(`[deploy] ${name} 定时触发器同步失败：${error instanceof Error ? error.message : String(error)}`)
                triggerStatus = { ok: false, created: [], deleted: [], kept: [] }
            }
        }
        const isFunctionOk = result.status === 0
            && (routeStatus === null || routeStatus.ok)
            && (triggerStatus === null || triggerStatus.ok)
        if (isFunctionOk && hash !== '') {
            const modTime = await readFunctionModTime(cliEntry, name, envId)
            writeDeployState(deployStatePath, envId, name, hash, modTime ?? '')
        }
        return {
            name,
            exitCode: result.status,
            status: isFunctionOk ? 0 : 1,
            skipped: false,
            routeStatus,
            triggerStatus,
        }
    }
    let cursor = 0
    const runWorker = async () => {
        while (cursor < pending.length) {
            const name = pending[cursor]
            cursor += 1
            results[functionNames.indexOf(name)] = await deployOne(name)
        }
    }
    await Promise.all(
        Array.from({ length: Math.min(deployConcurrency, pending.length) }, () => runWorker()),
    )
    printSummary(results)
}

/**
 * 解析部署脚本参数：--only <a,b> 分批部署，--all 含框架内建函数，--force 强制上传，--skip-verify 跳过自检，--dry-run 预演。
 * @param {readonly string[]} argv
 * @returns {{ only: string[], all: boolean, force: boolean, skipVerify: boolean, isDryRun: boolean }}
 */
export function readDeployOptions(argv) {
    const options = { only: [], all: false, force: false, skipVerify: false, isDryRun: false }
    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index]
        if (token === '--all') options.all = true
        else if (token === '--force') options.force = true
        else if (token === '--skip-verify') options.skipVerify = true
        else if (token === '--dry-run') options.isDryRun = true
        else if (token === '--only') {
            const value = argv[index + 1]
            if (typeof value !== 'string' || value.startsWith('-')) {
                throw new Error('[deploy] --only 缺少函数名，例：--only health')
            }
            options.only.push(...value.split(',').map((item) => item.trim()).filter((item) => item.length > 0))
            index += 1
        }
    }
    if (options.all && options.only.length > 0) {
        throw new Error('[deploy] --all 与 --only 不能同时使用')
    }
    return options
}

/**
 * 按构建来源计算部署目标：默认仅消费端函数，--all 为全部，--only 为精确指定。
 * @param {{ functions: ReadonlyArray<{ name: string, source?: string }>, availableNames: readonly string[] }} input
 * @param {{ only: readonly string[], all: boolean }} options
 * @returns {string[]}
 */
export function resolveDeployTargets({ functions, availableNames }, { only, all }) {
    const available = new Set(availableNames)
    let selected
    if (only.length > 0) {
        selected = [...new Set(only)]
        const unmatched = selected.filter((name) => !available.has(name))
        if (unmatched.length > 0) {
            throw new Error(`[deploy] --only 指定的函数未找到对应产物：${unmatched.join('、')}（已构建：${availableNames.join('、')}）`)
        }
    } else if (all) {
        selected = availableNames
    } else {
        const consumer = functions.filter((item) => item.source !== 'framework').map((item) => item.name)
        selected = consumer.length > 0 ? consumer : availableNames
    }
    const selectedSet = new Set(selected)
    return availableNames.filter((name) => selectedSet.has(name))
}

/** 读取构建期生成的函数来源清单：缺失即要求重新 build，不做全量猜测 */
function readManifest() {
    if (!existsSync(manifestPath)) {
        throw new Error('[deploy] 未找到 .cloudbase/manifest.json，请先执行 build')
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!Array.isArray(manifest?.functions)) {
        throw new Error('[deploy] .cloudbase/manifest.json 结构不完整，请重新执行 build')
    }
    return manifest.functions
}

const isMainModule = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMainModule) {
    const options = readDeployOptions(process.argv.slice(2))
    const functionNames = listDeployTargets()
    if (functionNames.length === 0) {
        throw new Error('.cloudbase/ 下未找到含 cloudbaserc.json 的函数目录，请先执行 build')
    }
    const manifestFunctions = readManifest()
    const targets = resolveDeployTargets(
        { functions: manifestFunctions, availableNames: functionNames },
        options,
    )
    const cliEntry = resolveCliEntry()
    const envId = readEnvId()
    console.log(`\n[deploy] 使用 CLI：${cliEntry}${options.isDryRun ? '（dry-run）' : ''}`)
    console.log(`[deploy] 目标函数（${String(targets.length)}）：${targets.join('、')}`)
    await deployAll(
        targets,
        cliEntry,
        envId,
        new Map(manifestFunctions.map((item) => [item.name, item.hash])),
        options.force || options.only.length > 0,
        options.skipVerify,
        options.isDryRun,
    )
}
