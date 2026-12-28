/**
 * 函数根解析测试：覆盖基座仓单根回落、业务项目双根扫描与框架根排除三类场景。
 * 复用约定：被测模块是 scripts/build/lib/function-roots.mjs 纯函数，只读临时目录结构。
 * 关键约束：仅存在 cloudbaseone 子目录时不误判为基座根（需含函数根或 apps 目录）；
 * 缺少 index.ts 的目录不计入函数集合。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

type ConsumerFunctionItem = { name: string, dir: string, source: 'base' | 'business' }
type FunctionRoots = {
    resolveBaseRoot: (projectRoot: string) => string
    resolveConsumerFunctionRoots: (projectRoot: string) => Array<{ source: 'base' | 'business', root: string }>
    collectConsumerFunctions: (projectRoot: string, excludeRoots?: readonly string[]) => ConsumerFunctionItem[]
}

const require = createRequire(import.meta.url)
const { collectConsumerFunctions, resolveBaseRoot, resolveConsumerFunctionRoots } = require(
    '../../scripts/build/lib/function-roots.mjs',
) as FunctionRoots

let projectRoot: string

/** 写入最小函数目录（含 index.ts） */
function createFunction(root: string, name: string, hasIndex = true): void {
    const dir = path.join(root, 'cloudfunctions', name)
    mkdirSync(dir, { recursive: true })
    if (hasIndex) writeFileSync(path.join(dir, 'index.ts'), 'export function main() {}\n')
}

beforeEach(() => {
    projectRoot = mkdtempSync(path.join(tmpdir(), 'cbf-roots-'))
})

afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true })
})

describe('resolveBaseRoot', () => {
    it('基座仓自身无 cloudbaseone 子目录时回落项目根', () => {
        expect(resolveBaseRoot(projectRoot)).toBe(projectRoot)
    })

    it('业务项目存在 cloudbaseone/apps 时基座根指向嵌套目录', () => {
        const baseRoot = path.join(projectRoot, 'cloudbaseone')
        mkdirSync(path.join(baseRoot, 'apps'), { recursive: true })
        expect(resolveBaseRoot(projectRoot)).toBe(baseRoot)
    })

    it('仅存在普通 cloudbaseone 目录时不算基座根', () => {
        mkdirSync(path.join(projectRoot, 'cloudbaseone'), { recursive: true })
        expect(resolveBaseRoot(projectRoot)).toBe(projectRoot)
    })
})

describe('collectConsumerFunctions', () => {
    it('基座仓单根扫描标注 base 来源', () => {
        createFunction(projectRoot, 'auth')
        createFunction(projectRoot, '_draft')
        createFunction(projectRoot, 'empty', false)
        const items = collectConsumerFunctions(projectRoot)
        expect(items.map((item: ConsumerFunctionItem) => `${item.source}:${item.name}`)).toEqual(['base:auth'])
    })

    it('业务项目同时扫描基座与业务双根', () => {
        const baseRoot = path.join(projectRoot, 'cloudbaseone')
        mkdirSync(path.join(baseRoot, 'apps'), { recursive: true })
        createFunction(baseRoot, 'auth')
        createFunction(projectRoot, 'order')
        const roots = resolveConsumerFunctionRoots(projectRoot)
        expect(roots.map((root: { source: string }) => root.source)).toEqual(['base', 'business'])
        const items = collectConsumerFunctions(projectRoot)
        expect(items.map((item: { source: string, name: string }) => `${item.source}:${item.name}`)).toEqual(['base:auth', 'business:order'])
    })

    it('excludeRoots 排除框架包函数根', () => {
        const baseRoot = path.join(projectRoot, 'cloudbaseone')
        mkdirSync(path.join(baseRoot, 'apps'), { recursive: true })
        createFunction(baseRoot, 'auth')
        createFunction(projectRoot, 'order')
        const items = collectConsumerFunctions(projectRoot, [path.join(baseRoot, 'cloudfunctions')])
        expect(items.map((item: ConsumerFunctionItem) => item.name)).toEqual(['order'])
    })
})
