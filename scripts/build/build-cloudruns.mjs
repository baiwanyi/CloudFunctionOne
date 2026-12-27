/**
 * 云托管常驻服务统一构建脚本：遍历 cloudruns/* 下含 index.ts 或 server.ts 的服务，
 * 用 esbuild 产出 Node 24 ESM 单文件，并生成容器部署所需的 Dockerfile 与最小 package.json。
 *
 * 复用约定：依赖 esbuild 与产物打包口径与 build-functions.mjs 一致；产物落在
 * .cloudbase/cloudruns/<name>/，清单写入 .cloudbase/cloudruns/manifest.json，供 verify 与 deploy 复用。
 * 关键约束：服务名取目录名且唯一；@cloudbase/js-sdk 保持 external，由容器依赖承载；
 * 传入 only 时只重建目标服务，保留其余产物与清单；容器端口由平台注入的 PORT 决定，默认 3000。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { build } from 'esbuild'
import { measureGzip } from './lib/dependencies.mjs'

const projectRoot = typeof process.env['CBF_ROOT'] === 'string' && process.env['CBF_ROOT'].length > 0
    ? path.resolve(process.env['CBF_ROOT'])
    : process.cwd()
const sourceRoot = path.join(projectRoot, 'cloudruns')
const distRoot = path.join(projectRoot, '.cloudbase', 'cloudruns')
const manifestPath = path.join(distRoot, 'manifest.json')

const DOCKERFILE = `FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY server.js /app/server.js
COPY package.json /app/package.json
EXPOSE 3000
CMD ["node", "server.js"]
`

const PACKAGE_JSON = `${JSON.stringify({ type: 'module' }, null, 4)}\n`

/** 扫描 cloudruns/* 下含入口文件的服务目录 */
export function collectCloudRunDirs(root = sourceRoot) {
    if (!existsSync(root)) return []
    return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
        .map((entry) => {
            const dir = path.join(root, entry.name)
            const entryFile = ['server.ts', 'index.ts'].find((name) => existsSync(path.join(dir, name)))
            return entryFile === undefined ? null : { name: entry.name, dir, entryFile }
        })
        .filter((item) => item !== null)
}

/** 读取服务配置；缺省时服务名取目录名、端口 3000 */
function readServiceConfig(item) {
    const configPath = path.join(item.dir, 'cloudrun.config.ts')
    if (!existsSync(configPath)) return { name: item.name, port: 3000 }
    const source = readFileSync(configPath, 'utf8')
    const nameMatch = /name:\s*'([^']+)'/u.exec(source)
    const portMatch = /port:\s*(\d+)/u.exec(source)
    const port = portMatch === null ? 3000 : Number(portMatch[1])
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
        throw new Error(`[cloudrun] ${item.name}/cloudrun.config.ts 端口不合法`)
    }
    return { name: nameMatch?.[1] ?? item.name, port }
}

/**
 * 构建全部云托管常驻服务。
 * @param {{ silent?: boolean, only?: readonly string[] | null }} options
 */
export async function buildCloudRuns({ silent = false, only = null } = {}) {
    const log = silent ? (...args) => console.error(...args) : console.log
    const items = collectCloudRunDirs()
    const names = items.map((item) => item.name)
    if (new Set(names).size !== names.length) {
        throw new Error('[cloudrun] 服务目录名重复')
    }
    const targets = only === null ? items : items.filter((item) => only.includes(item.name))
    mkdirSync(distRoot, { recursive: true })

    const previous = existsSync(manifestPath)
        ? JSON.parse(readFileSync(manifestPath, 'utf8'))
        : { services: [] }
    const services = only === null ? [] : [...previous.services.filter((item) => !targets.some((target) => target.name === item.name))]

    for (const item of targets) {
        const config = readServiceConfig(item)
        const deployDir = path.join(distRoot, config.name)
        rmSync(deployDir, { recursive: true, force: true })
        mkdirSync(deployDir, { recursive: true })
        const bundlePath = path.join(deployDir, 'server.js')
        await build({
            absWorkingDir: item.dir,
            entryPoints: [item.entryFile],
            outfile: bundlePath,
            bundle: true,
            platform: 'node',
            target: 'node24',
            format: 'esm',
            sourcemap: false,
            minify: true,
            keepNames: true,
            legalComments: 'none',
            external: ['@cloudbase/js-sdk'],
            logLevel: 'info',
        })
        writeFileSync(path.join(deployDir, 'Dockerfile'), DOCKERFILE, 'utf8')
        writeFileSync(path.join(deployDir, 'package.json'), PACKAGE_JSON, 'utf8')
        const bytes = readFileSync(bundlePath)
        const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
        const size = measureGzip(bundlePath)
        services.push({
            name: config.name,
            port: config.port,
            dir: path.relative(projectRoot, deployDir).split(path.sep).join('/'),
            entry: item.entryFile,
            digest,
            gzip: size.gzBytes,
        })
        log(`[cloudrun] ${config.name}/ 完成（server.js ${Math.round(size.rawBytes / 1024)} KiB，gzip ${Math.round(size.gzBytes / 1024)} KiB）`)
    }

    services.sort((left, right) => left.name.localeCompare(right.name))
    writeFileSync(manifestPath, `${JSON.stringify({ services }, null, 4)}\n`, 'utf8')
    return { services }
}

const entry = process.argv[1]
if (entry !== undefined && path.resolve(entry) === path.resolve(new URL(import.meta.url).pathname)) {
    const onlyArg = process.argv.indexOf('--only')
    const only = onlyArg === -1 ? null : (process.argv[onlyArg + 1] ?? '').split(',').map((item) => item.trim()).filter(Boolean)
    await buildCloudRuns({ only }).catch((error) => {
        console.error(`[cloudrun] 构建失败：${error instanceof Error ? error.message : String(error)}`)
        process.exitCode = 1
    })
}
