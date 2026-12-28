/**
 * 函数根解析：统一解析基座与业务两类消费端云函数源码目录。
 * 复用约定：build-functions 与后续契约收集共用同一目录约定，避免多套扫描口径漂移。
 * 关键约束：业务项目以存在 cloudbaseone 子目录判定基座根，基座仓与旧布局回落项目根保持单根兼容；
 * 同名冲突不在此处处理，由调用方按来源显式报错。
 */
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

/**
 * 解析基座根目录：业务项目为 projectRoot/cloudbaseone，基座仓自身为 projectRoot。
 * @param {string} projectRoot 项目根目录
 * @returns {string} 基座根目录绝对路径
 */
export function resolveBaseRoot(projectRoot) {
    const nested = path.join(projectRoot, 'cloudbaseone')
    if (existsSync(nested) && (existsSync(path.join(nested, 'cloudfunctions')) || existsSync(path.join(nested, 'apps')))) {
        return nested
    }
    return projectRoot
}

/**
 * 解析消费端云函数根目录列表（基座 + 业务）。
 * @param {string} projectRoot 项目根目录
 * @returns {Array<{ source: 'base' | 'business', root: string }>}
 */
export function resolveConsumerFunctionRoots(projectRoot) {
    const baseRoot = resolveBaseRoot(projectRoot)
    const roots = [{ source: 'base', root: path.join(baseRoot, 'cloudfunctions') }]
    if (path.resolve(baseRoot) !== path.resolve(projectRoot)) {
        roots.push({ source: 'business', root: path.join(projectRoot, 'cloudfunctions') })
    }
    return roots
}

/**
 * 枚举消费端函数目录：忽略下划线与点开头项，缺少 index.ts 的目录跳过。
 * @param {string} projectRoot 项目根目录
 * @param {readonly string[]} excludeRoots 不参与消费端扫描的目录（如框架包自身函数根）
 * @returns {Array<{ name: string, dir: string, source: 'base' | 'business' }>}
 */
export function collectConsumerFunctions(projectRoot, excludeRoots = []) {
    const excluded = new Set(excludeRoots.map((root) => path.resolve(root)))
    const items = []
    for (const { source, root } of resolveConsumerFunctionRoots(projectRoot)) {
        if (excluded.has(path.resolve(root)) || !existsSync(root)) continue
        const entries = readdirSync(root, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
            .map((entry) => entry.name)
            .sort()
        for (const name of entries) {
            const dir = path.join(root, name)
            if (existsSync(path.join(dir, 'index.ts'))) {
                items.push({ name, dir, source })
            }
        }
    }
    return items
}
