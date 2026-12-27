/**
 * 云托管构建与校验单元测试：验证服务目录扫描规则与产物自检判据。
 * 复用约定：仅在临时目录构造最小文件结构，不执行 esbuild 构建、不调用云端 CLI。
 * 关键约束：下划线与点开头目录、无入口目录必须被忽略；产物三件套缺失时自检必须判失败。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

interface CloudRunBuildModule {
    collectCloudRunDirs: (root: string) => Array<{ name: string; dir: string; entryFile: string }>
}
interface CloudRunVerifyModule {
    verifyCloudRuns: (log?: (line: string) => void, root?: string) => {
        passed: boolean
        total: number
        failed: number
    }
}

const require = createRequire(import.meta.url)
const buildModule = require('../../scripts/build/build-cloudruns.mjs') as CloudRunBuildModule
const verifyModule = require('../../scripts/build/verify-cloudruns.mjs') as CloudRunVerifyModule

const tempDirs: string[] = []

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    }
})

function createTempRoot(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'cbf-cloudrun-'))
    tempDirs.push(dir)
    return dir
}

describe('cloudruns 构建扫描', () => {
    it('仅收录含 server.ts 或 index.ts 的服务目录，忽略草稿与空目录', () => {
        const root = createTempRoot()
        const cloudruns = path.join(root, 'cloudruns')
        for (const name of ['_draft', '.hidden', 'empty', 'ws-service', 'api-service']) {
            mkdirSync(path.join(cloudruns, name), { recursive: true })
        }
        writeFileSync(path.join(cloudruns, 'ws-service', 'server.ts'), 'export const ok = true\n')
        writeFileSync(path.join(cloudruns, 'api-service', 'index.ts'), 'export const ok = true\n')
        const found = buildModule.collectCloudRunDirs(cloudruns).map((item) => `${item.name}:${item.entryFile}`).sort()
        expect(found).toEqual(['api-service:index.ts', 'ws-service:server.ts'])
    })
})

describe('cloudruns 产物自检', () => {
    it('无清单时判定通过且总数为零', () => {
        expect(verifyModule.verifyCloudRuns(undefined, createTempRoot())).toMatchObject({
            passed: true,
            total: 0,
            failed: 0,
        })
    })

    it('清单中服务缺少产物三件套时判定失败', () => {
        const root = createTempRoot()
        const dir = path.join(root, '.cloudbase/cloudruns', 'display-ws')
        mkdirSync(dir, { recursive: true })
        writeFileSync(
            path.join(root, '.cloudbase/cloudruns', 'manifest.json'),
            JSON.stringify({ services: [{ name: 'display-ws', dir: '.cloudbase/cloudruns/display-ws', port: 3000 }] }),
            'utf8',
        )
        expect(verifyModule.verifyCloudRuns(undefined, root)).toMatchObject({
            passed: false,
            total: 1,
            failed: 1,
        })
    })
})
