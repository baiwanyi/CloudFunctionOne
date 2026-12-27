/**
 * 云托管产物自检：校验服务产物三件套、清单一致性与 server.js 语法。
 * 复用约定：读取 build-cloudruns.mjs 生成的 .cloudbase/cloudruns/manifest.json，与 verify-bundle.mjs 同级职责。
 * 关键约束：不执行业务代码、不监听端口；任一服务缺失或语法错误即判定自检失败。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

const projectRoot = typeof process.env['CBF_ROOT'] === 'string' && process.env['CBF_ROOT'].length > 0
    ? path.resolve(process.env['CBF_ROOT'])
    : process.cwd()
/** 校验云托管产物，返回汇总结果；可显式指定工程根以便测试隔离 */
export function verifyCloudRuns(log = () => undefined, root = projectRoot) {
    const manifest = path.join(root, '.cloudbase', 'cloudruns', 'manifest.json')
    if (!existsSync(manifest)) return { passed: true, total: 0, failed: 0, services: [] }
    const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
    const services = Array.isArray(parsed.services) ? parsed.services : []
    let failed = 0
    for (const service of services) {
        const dir = path.join(root, service.dir)
        const missing = ['server.js', 'Dockerfile', 'package.json'].filter((name) => !existsSync(path.join(dir, name)))
        let syntaxOk = missing.length === 0
        if (syntaxOk) {
            const check = spawnSync(process.execPath, ['--check', path.join(dir, 'server.js')], { encoding: 'utf8' })
            syntaxOk = check.status === 0
        }
        if (missing.length > 0 || !syntaxOk) {
            failed++
            log(`[verify] cloudrun ${service.name} 失败：${missing.length > 0 ? `缺失 ${missing.join('、')}` : 'server.js 语法错误'}`)
        } else {
            log(`[verify] cloudrun ${service.name} 产物三件套与语法通过`)
        }
    }
    return { passed: failed === 0, total: services.length, failed, services }
}

const entry = process.argv[1]
if (entry !== undefined && path.resolve(entry) === path.resolve(new URL(import.meta.url).pathname)) {
    const result = verifyCloudRuns((line) => console.log(line))
    console.log(`[verify] 云托管汇总：${result.total} 个服务，失败 ${result.failed} 项`)
    if (!result.passed) process.exitCode = 1
}
