/**
 * 部署状态与未变更判定：按环境记录上次成功部署的产物摘要，跳过内容未变的上传。
 * 复用约定：状态文件位于 node_modules/.cache 下，与 .cloudbase 产物分离，增量构建不清空；
 * 写入采用临时文件原子替换，供并发部署 worker 安全调用。
 * 关键约束：摘要为空或显式强制部署时一律执行上传；环境 ID 隔离，避免跨环境污染判定。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/**
 * 判定函数是否可跳过部署：本地产物摘要与云端 ModTime 均需与上次成功部署记录一致。
 * @param {string} hash 当前产物摘要
 * @param {{ hash: string, modTime: string } | undefined} record 上次成功部署记录
 * @param {boolean} forceDeploy 是否强制部署
 * @param {string | null} remoteModTime 云端函数当前 ModTime
 * @returns {boolean}
 */
export function isFunctionUnchanged(hash, record, forceDeploy, remoteModTime) {
    return !forceDeploy
        && typeof hash === 'string' && hash.length > 0
        && record !== undefined && record !== null
        && record.hash === hash
        && typeof remoteModTime === 'string' && remoteModTime.length > 0
        && record.modTime === remoteModTime
}

/** 读取指定环境的上次成功部署记录映射 */
export function readDeployState(statePath, envId) {
    if (!existsSync(statePath)) return {}
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    return state?.[envId] ?? {}
}

/** 原子写入指定环境下单个函数的部署摘要与云端 ModTime */
export function writeDeployState(statePath, envId, name, hash, modTime) {
    const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {}
    const envState = state[envId] ?? {}
    envState[name] = { hash, modTime }
    state[envId] = envState
    mkdirSync(path.dirname(statePath), { recursive: true })
    const tempPath = `${statePath}.${process.pid}.tmp`
    writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    renameSync(tempPath, statePath)
}
