/**
 * 构建期依赖闭包与体积统计：把 esbuild external 的外部包按真实依赖树复制进部署目录。
 * 复用约定：所有函数共用同一套解析规则，包根以 name 命中为准，避免把上层目录误判为包根。
 * 关键约束：同名依赖解析到不同真实路径时直接失败，不做有损扁平化；按产物与各依赖包内实际
 * require 静态追踪可达包与可达文件，剔除仅存在于 package.json 声明的未使用依赖与未加载入口；
 * 含动态 require 的包保留全部声明依赖与整包文件，避免运行时拼路径缺包；可选共享缓存以硬链接复用。
 */
import { createHash } from 'node:crypto'
import {
    copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { copyFile, link, mkdir, readdir, readFile } from 'node:fs/promises'
import { createRequire, isBuiltin } from 'node:module'
import path from 'node:path'
import { gzipSync } from 'node:zlib'

/** 打包时不复制的目录：测试、示例、文档站与仓库元数据，运行时不会 require */
const SKIPPED_DIRECTORIES = new Set(['test', 'tests', '__tests__', 'examples', 'docs', '.github'])

/** 打包时不复制的文件类型：类型声明、说明文档、sourcemap 与纯文本，运行时不会加载 */
const SKIPPED_EXTENSIONS = ['.map', '.d.ts', '.md', '.markdown', '.txt']

/** 从入口文件向上定位包根：以 name 命中为准，避免把上层目录误判为包根 */
export function resolvePackageRoot(requireFrom, name) {
    const entry = requireFrom.resolve(name)
    let current = path.dirname(entry)
    for (;;) {
        const candidate = path.join(current, 'package.json')
        if (existsSync(candidate)) {
            const manifest = JSON.parse(readFileSync(candidate, 'utf8'))
            if (manifest['name'] === name) {
                return { root: current, manifest }
            }
        }
        const parent = path.dirname(current)
        if (parent === current) {
            throw new Error(`无法定位依赖 ${name} 的包根目录`)
        }
        current = parent
    }
}

/**
 * 收集依赖闭包：每个依赖都以「依赖方自身位置」为基点解析，从而拿到它实际使用的版本。
 * 类型包（@types/*）与内置模块不进包，也不记为解析失败；解析失败的依赖由隔离加载探针兜底。
 * @param {string[]} seedNames 入口实际 require 到的外部包
 * @param {NodeRequire} rootRequire 项目根 package.json 的 require
 * @returns {{ resolved: Map<string, { root: string, version: string }>, skipped: string[] }}
 */
export function collectDependencyClosure(seedNames, rootRequire) {
    const resolved = new Map()
    const skipped = []
    const pending = seedNames.map((name) => ({ name, requester: rootRequire }))
    while (pending.length > 0) {
        const { name, requester } = pending.shift()
        const known = resolved.get(name)
        let found
        try {
            found = resolvePackageRoot(requester, name)
        } catch {
            if (known === undefined) {
                skipped.push(name)
            }
            continue
        }
        if (known !== undefined) {
            if (known.root !== found.root) {
                throw new Error(`依赖 ${name} 解析到两个真实路径（${known.root} / ${found.root}），扁平打包会错位`)
            }
            continue
        }
        resolved.set(name, { root: found.root, version: found.manifest['version'] ?? '0.0.0' })
        const childRequire = createRequire(path.join(found.root, 'package.json'))
        const dependencies = found.manifest['dependencies'] ?? {}
        const optionalDependencies = found.manifest['optionalDependencies'] ?? {}
        for (const dependency of Object.keys({ ...dependencies, ...optionalDependencies })) {
            if (dependency.startsWith('@types/') || isBuiltin(dependency)) {
                continue
            }
            pending.push({ name: dependency, requester: childRequire })
        }
    }
    return { resolved, skipped }
}

/** 从 require 说明符中取顶层包名，忽略相对路径与内置模块 */
function topLevelPackage(specifier) {
    if (specifier.startsWith('.') || specifier.startsWith('/')) return null
    const parts = specifier.startsWith('@') ? specifier.split('/').slice(0, 2) : [specifier.split('/')[0]]
    return parts.join('/') || null
}

/**
 * 扫描单个包内 JS 文件的 require 静态引用，并识别动态 require。
 * @param {string} root 包根目录
 * @returns {{ packages: Set<string>, dynamic: boolean }}
 */
function collectPackageRequires(root) {
    const packages = new Set()
    let dynamic = false
    const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name)
            if (entry.isDirectory()) {
                if (entry.name === 'node_modules' || entry.name === '.bin' || SKIPPED_DIRECTORIES.has(entry.name)) continue
                walk(full)
                continue
            }
            if (!/\.(?:js|cjs|mjs)$/u.test(entry.name)) continue
            const text = readFileSync(full, 'utf8')
            // optionalRequire 按字符拼接加载可选依赖，静态不可见，须保留包内全部声明依赖
            if (/optionalRequire\s*\(/u.test(text)) dynamic = true
            for (const match of text.matchAll(/require\(\s*(?:(["'])([^"']+)\1|([^)"']))/gu)) {
                const specifier = match[2]
                if (specifier === undefined) {
                    dynamic = true
                    continue
                }
                const name = topLevelPackage(specifier)
                if (name !== null) packages.add(name)
            }
        }
    }
    walk(root)
    return { packages, dynamic }
}

/**
 * 按实际 require 可达性剪枝依赖闭包：剔除仅由 package.json 声明、运行时从未加载的包。
 * 含动态 require 的包保留其全部声明依赖；返回新的 Map 与剔除清单，不修改入参。
 * @param {Map<string, { root: string, version: string }>} resolved collectDependencyClosure 的结果
 * @param {string} entryText 入口产物文本（index.js + server.js）
 * @returns {{ resolved: Map<string, { root: string, version: string }>, removed: string[] }}
 */
export function pruneUnreachableDependencies(resolved, entryText) {
    const reachable = new Set()
    const rootPackages = new Set()
    for (const match of entryText.matchAll(/require\(\s*(["'])([^"']+)\1\s*\)/gu)) {
        const name = topLevelPackage(match[2] ?? '')
        if (name !== null && resolved.has(name)) rootPackages.add(name)
    }
    const pending = [...rootPackages]
    const scanned = new Map()
    const declaredOf = (name) => {
        const manifest = JSON.parse(readFileSync(path.join(resolved.get(name).root, 'package.json'), 'utf8'))
        return Object.keys({ ...(manifest['dependencies'] ?? {}), ...(manifest['optionalDependencies'] ?? {}) })
            .filter((dep) => resolved.has(dep))
    }
    while (pending.length > 0) {
        const name = pending.pop()
        if (reachable.has(name) || !resolved.has(name)) continue
        reachable.add(name)
        let info = scanned.get(name)
        if (info === undefined) {
            info = collectPackageRequires(resolved.get(name).root)
            scanned.set(name, info)
        }
        for (const dep of info.packages) {
            if (resolved.has(dep) && !reachable.has(dep)) pending.push(dep)
        }
        if (info.dynamic) {
            for (const dep of declaredOf(name)) {
                if (!reachable.has(dep)) pending.push(dep)
            }
        }
    }
    const pruned = new Map([...resolved].filter(([name]) => reachable.has(name)))
    const removed = [...resolved.keys()].filter((name) => !reachable.has(name))
    return { resolved: pruned, removed }
}

/** 解析包入口文件：优先 Node 条件导出，其次 main，最后 index.js */
function resolvePackageEntry(root, manifest) {
    const exportsField = manifest['exports']
    const dot = exportsField !== null && typeof exportsField === 'object' ? (exportsField['.'] ?? exportsField) : null
    const candidates = []
    if (dot !== null && typeof dot === 'object') {
        for (const key of ['node', 'require']) {
            const entry = dot[key]
            if (typeof entry === 'string') candidates.push(entry)
            else if (entry !== null && typeof entry === 'object') {
                for (const condition of ['require', 'default']) {
                    if (typeof entry[condition] === 'string') candidates.push(entry[condition])
                }
            }
        }
    }
    if (typeof manifest['main'] === 'string') candidates.push(manifest['main'])
    for (const candidate of candidates) {
        const resolved = resolveRelativeFile(root, '', candidate.replace(/^\.\//u, ''))
        if (resolved !== null) return resolved
    }
    return resolveRelativeFile(root, '', 'index.js') ?? 'index.js'
}

/** 在包根下解析相对说明符为实际文件，返回相对包根路径 */
function resolveRelativeFile(root, fromFile, specifier) {
    const absolute = path.resolve(root, path.dirname(fromFile), specifier)
    const relative = path.relative(root, absolute)
    if (relative.startsWith('..') || path.isAbsolute(relative)) return null
    for (const candidate of [relative, `${relative}.js`, `${relative}.cjs`, `${relative}.mjs`, path.join(relative, 'index.js')]) {
        const full = path.join(root, candidate)
        if (existsSync(full) && statSync(full).isFile()) {
            return candidate.split(path.sep).join('/')
        }
    }
    return null
}

/**
 * 追踪包内实际可达文件：从产物与各包入口的静态 require 出发，沿相对引用展开。
 * 包内出现动态 require 时该包返回 null（整包复制）；出现 optionalRequire 等可选依赖加载时
 * 将其声明依赖一并纳入追踪，避免运行时按字符拼接加载的包缺失。
 * @param {Map<string, { root: string, version: string }>} resolved 可达包闭包
 * @param {string} entryText 入口产物文本（index.js + server.js）
 * @returns {Map<string, Set<string> | null>}
 */
export function traceReachableFiles(resolved, entryText) {
    const demands = new Map()
    const addDemand = (name, sub) => {
        if (!resolved.has(name)) return false
        if (!demands.has(name)) demands.set(name, new Set())
        const set = demands.get(name)
        if (set.has(sub)) return false
        set.add(sub)
        return true
    }
    for (const match of entryText.matchAll(/require\(\s*(["'])([^"']+)\1\s*\)/gu)) {
        const specifier = match[2] ?? ''
        const name = topLevelPackage(specifier)
        if (name !== null) addDemand(name, specifier.slice(name.length).replace(/^\/+/u, ''))
    }
    const manifests = new Map()
    for (const [name, { root }] of resolved) {
        manifests.set(name, JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')))
    }
    const collectExportTargets = (value, out) => {
        if (typeof value === 'string') {
            if (value.startsWith('./')) out.add(value.replace(/^\.\//u, ''))
            return
        }
        if (value !== null && typeof value === 'object') {
            for (const child of Object.values(value)) collectExportTargets(child, out)
        }
    }
    const traceOne = (name, root, entries) => {
        const manifest = manifests.get(name)
        const reachable = new Set(['package.json'])
        const pending = []
        for (const sub of entries) {
            const file = sub === '' ? resolvePackageEntry(root, manifest) : resolveRelativeFile(root, '', sub)
            if (file !== null) pending.push(file)
        }
        let dynamic = false
        let optionalDeps = false
        let demandChanged = false
        while (pending.length > 0) {
            const current = pending.pop()
            if (reachable.has(current)) continue
            reachable.add(current)
            const text = readFileSync(path.join(root, current), 'utf8')
            for (const match of text.matchAll(/require\(\s*(?:(["'])([^"']+)\1|([^)"']))/gu)) {
                const specifier = match[2]
                if (specifier === undefined) {
                    dynamic = true
                    continue
                }
                if (!specifier.startsWith('.')) {
                    const depName = topLevelPackage(specifier)
                    if (depName !== null && addDemand(depName, specifier.slice(depName.length).replace(/^\/+/u, ''))) {
                        demandChanged = true
                    }
                    continue
                }
                const relative = resolveRelativeFile(root, current, specifier)
                if (relative !== null) pending.push(relative)
            }
            if (/optionalRequire\s*\(/u.test(text)) optionalDeps = true
        }
        return { reachable, dynamic, optionalDeps, demandChanged }
    }
    let changed = true
    let result = new Map()
    while (changed) {
        changed = false
        result = new Map()
        for (const [name, { root }] of resolved) {
            const info = traceOne(name, root, demands.get(name) ?? new Set(['']))
            if (info.demandChanged) changed = true
            if (info.optionalDeps) {
                const manifest = manifests.get(name)
                // 可选依赖加载可能指向包的任意 exports 子路径，全部纳入追踪
                const exportTargets = new Set()
                collectExportTargets(manifest['exports'], exportTargets)
                for (const target of exportTargets) {
                    if (addDemand(name, target)) changed = true
                }
                for (const dep of Object.keys({ ...(manifest['dependencies'] ?? {}), ...(manifest['optionalDependencies'] ?? {}) })) {
                    if (addDemand(dep, '')) changed = true
                }
            }
            result.set(name, info.dynamic ? null : info.reachable)
        }
    }
    return result
}

/**
 * 把依赖树复制到目标目录：dereference 符号链接，排除嵌套 node_modules 与文档类文件；
 * 传入 reachableFiles 时仅复制追踪到的文件（值为 null 的包整包复制）。
 * @returns {{ bytes: number, count: number }}
 */
function copyDependencies(resolved, targetDirectory, reachableFiles = null) {
    mkdirSync(targetDirectory, { recursive: true })
    let bytes = 0
    for (const [name, { root }] of resolved) {
        const destination = path.join(targetDirectory, name)
        mkdirSync(path.dirname(destination), { recursive: true })
        const files = reachableFiles?.get(name) ?? null
        if (files === null) {
            cpSync(root, destination, {
                recursive: true,
                dereference: true,
                filter: (source) => {
                    const base = path.basename(source)
                    if (base === 'node_modules' || base === '.bin') {
                        return false
                    }
                    if (SKIPPED_DIRECTORIES.has(base)) {
                        return false
                    }
                    return !SKIPPED_EXTENSIONS.some((suffix) => source.endsWith(suffix))
                },
            })
            bytes += measureDirectory(destination)
            continue
        }
        for (const relative of files) {
            const target = path.join(destination, relative)
            mkdirSync(path.dirname(target), { recursive: true })
            copyFileSync(path.join(root, relative), target)
            bytes += statSync(target).size
        }
    }
    return { bytes, count: resolved.size }
}

/** 逐文件硬链接缓存目录：硬链接不可用时退回复制，保证产物完整 */
async function linkDirectoryContents(sourceRoot, targetRoot) {
    await mkdir(targetRoot, { recursive: true })
    let linked = 0
    let copied = 0
    const walk = async (dir) => {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
            const source = path.join(dir, entry.name)
            const destination = path.join(targetRoot, path.relative(sourceRoot, source))
            if (entry.isDirectory()) {
                await mkdir(destination, { recursive: true })
                await walk(source)
                continue
            }
            await mkdir(path.dirname(destination), { recursive: true })
            try {
                await link(source, destination)
                linked += 1
            } catch {
                await copyFile(source, destination)
                copied += 1
            }
        }
    }
    await walk(sourceRoot)
    return { linked, copied }
}

/** 同一缓存目录的初始化 Promise，避免并发构建同时重建缓存 */
const cacheInitPromises = new Map()

/**
 * 把依赖树材质化到目标 node_modules：传入 cacheDirectory 时缓存一份并按硬链接复用，
 * 避免多函数重复复制同一份依赖文件。
 * @returns {Promise<{ bytes: number, count: number, linked?: number, copied?: number }>}
 */
export async function materializeDependencies(resolved, targetDirectory, cacheDirectory = null, reachableFiles = null) {
    mkdirSync(targetDirectory, { recursive: true })
    if (cacheDirectory === null) {
        return copyDependencies(resolved, targetDirectory, reachableFiles)
    }
    const cacheModules = path.join(cacheDirectory, 'node_modules')
    const readyPath = path.join(cacheDirectory, '.ready')
    let init = cacheInitPromises.get(cacheDirectory)
    if (init === undefined) {
        init = (async () => {
            if (!existsSync(readyPath)) {
                rmSync(cacheDirectory, { recursive: true, force: true })
                const { count } = copyDependencies(resolved, cacheModules, reachableFiles)
                writeFileSync(readyPath, `${JSON.stringify({ count })}\n`, 'utf8')
            }
        })()
        cacheInitPromises.set(cacheDirectory, init)
    }
    await init
    const { linked, copied } = await linkDirectoryContents(cacheModules, targetDirectory)
    return { bytes: measureDirectory(cacheModules), count: resolved.size, linked, copied }
}

/** 递归统计目录字节数 */
export function measureDirectory(directory) {
    let total = 0
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const fullPath = path.join(directory, entry.name)
        if (entry.isDirectory()) {
            total += measureDirectory(fullPath)
        } else if (entry.isFile()) {
            total += statSync(fullPath).size
        }
    }
    return total
}

/**
 * 计算函数部署目录的内容摘要：按相对路径排序后逐文件更新路径与内容，供部署跳过未变更函数。
 * @param {string} deployDir 函数产物目录
 * @returns {string} 16 位十六进制摘要
 */
export async function computeDeployHash(deployDir) {
    const hash = createHash('sha256')
    const walk = async (directory) => {
        const entries = (await readdir(directory, { withFileTypes: true }))
            .sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
            const fullPath = path.join(directory, entry.name)
            if (entry.isDirectory()) {
                await walk(fullPath)
                continue
            }
            const relative = path.relative(deployDir, fullPath).split(path.sep).join('/')
            hash.update(relative).update('\0').update(await readFile(fullPath))
        }
    }
    await walk(deployDir)
    return hash.digest('hex').slice(0, 16)
}

/**
 * 计算产物的 gzip 体积：只做体积报告、不落盘。
 * 云函数只能执行 .js，平台上传自带压缩，额外生成 .gz 既不会被加载也没有传输收益。
 */
export function measureGzip(filePath) {
    const raw = readFileSync(filePath)
    return { rawBytes: raw.length, gzBytes: gzipSync(raw, { level: 9 }).length }
}
