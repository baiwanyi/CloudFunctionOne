/**
 * 云托管部署脚本：读取 .cloudbase/cloudruns/manifest.json，逐个调用 tcb cloudrun deploy 发布新版本。
 * 复用约定：tcb CLI 定位、超时与静默缓冲与 deploy-functions.mjs 同构；--dry-run 只打印命令不执行云端调用。
 * 关键约束：服务名与端口来自构建产物清单，环境 ID 来自 .env 的 CLOUDBASE_ENV_ID（可用 --env-id 覆盖）；
 * 未找到产物清单时直接报错，不做静默降级；部署前须完成 tcb login。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)
const projectRoot = typeof process.env['CBF_ROOT'] === 'string' && process.env['CBF_ROOT'].length > 0
    ? path.resolve(process.env['CBF_ROOT'])
    : process.cwd()
const manifestPath = path.join(projectRoot, '.cloudbase', 'cloudruns', 'manifest.json')
const cliTimeoutMs = 300000

/** 定位 tcb CLI：优先项目本地依赖，回退全局安装（Windows 下不走 .cmd shim） */
function resolveCliEntry() {
    try {
        return require.resolve('@cloudbase/cli/bin/tcb')
    } catch {
        const globalRoot = process.env['AppData'] === undefined ? null : path.join(process.env['AppData'], 'npm', 'node_modules')
        if (globalRoot !== null) {
            const candidate = path.join(globalRoot, '@cloudbase', 'cli', 'bin', 'tcb')
            if (existsSync(candidate)) return candidate
        }
        throw new Error('未找到 @cloudbase/cli：请安装 @cloudbase/cli 并先执行 tcb login')
    }
}

/** 执行 tcb 子命令，带超时与输出缓冲 */
function runCli(cliEntry, args, label) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [cliEntry, ...args], {
            cwd: projectRoot,
            env: { ...process.env },
            stdio: ['pipe', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk })
        child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
        const timer = setTimeout(() => {
            child.kill()
            reject(new Error(`[cloudrun] CLI 超时（${cliTimeoutMs}ms）：tcb ${args.join(' ')}`))
        }, cliTimeoutMs)
        child.on('error', (error) => { clearTimeout(timer); reject(error) })
        child.on('close', (status) => {
            clearTimeout(timer)
            resolve({ status, stdout, stderr, label })
        })
    })
}

function readEnvId() {
    const envPath = path.join(projectRoot, '.env')
    const values = {}
    if (existsSync(envPath)) {
        for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/u)) {
            const matched = /^([A-Z0-9_]+)=(.*)$/u.exec(line)
            if (matched !== null) values[matched[1]] = matched[2].replace(/^["']|["']$/gu, '')
        }
    }
    return process.env['CLOUDBASE_ENV_ID']?.trim() || values['CLOUDBASE_ENV_ID']?.trim() || null
}

function parseFlags(argv) {
    const flags = { dryRun: false, only: null, envId: null }
    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index]
        if (arg === '--dry-run') flags.dryRun = true
        else if (arg === '--only') flags.only = (argv[++index] ?? '').split(',').map((item) => item.trim()).filter(Boolean)
        else if (arg === '--env-id') flags.envId = argv[++index] ?? null
    }
    return flags
}

async function main() {
    const flags = parseFlags(process.argv.slice(2))
    if (!existsSync(manifestPath)) {
        throw new Error('[cloudrun] 未找到 .cloudbase/cloudruns/manifest.json，请先执行 cbf build')
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const services = Array.isArray(manifest.services) ? manifest.services : []
    const targets = flags.only === null ? services : services.filter((service) => flags.only.includes(service.name))
    if (targets.length === 0) {
        throw new Error('[cloudrun] 未匹配到任何待部署服务')
    }
    const envId = flags.envId ?? readEnvId()
    if (envId === null && !flags.dryRun) {
        throw new Error('[cloudrun] 缺少 CLOUDBASE_ENV_ID，请在 .env 中配置或通过 --env-id 指定')
    }
    const cliEntry = flags.dryRun ? null : resolveCliEntry()
    for (const service of targets) {
        const args = [
            'cloudrun', 'deploy',
            '--service-name', service.name,
            '--env-id', envId ?? '<CLOUDBASE_ENV_ID>',
            '--port', String(service.port),
            '--force',
        ]
        if (flags.dryRun) {
            console.log(`[cloudrun][dry-run] tcb ${args.join(' ')}`)
            continue
        }
        console.log(`[cloudrun] 部署 ${service.name}（端口 ${service.port}）`)
        const result = await runCli(cliEntry, args, service.name)
        console.log(result.stdout.trimEnd())
        if (result.status !== 0) {
            console.error(result.stderr.trimEnd())
            throw new Error(`[cloudrun] ${service.name} 部署失败（退出码 ${String(result.status)}）`)
        }
    }
    console.log(`[cloudrun] 部署完成：${targets.map((service) => service.name).join('、')}`)
}

await main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
})
