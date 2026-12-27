/**
 * 云托管独立命令：仅处理 cloudruns/* 的构建、自检与部署，不触碰云函数产物。
 * 复用约定：构建与自检直接调用 scripts/build 下的导出函数，部署复用 deploy-cloudruns.mjs；
 * 输出通道、退出码与 --json 语义与 pipeline 命令一致。
 * 关键约束：deploy 默认先构建最新产物，--skip-build 可跳过；--dry-run 只打印 tcb 命令。
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFlag, readValue } from '../lib/args.mjs'
import { emit, log, packageRoot } from '../lib/context.mjs'
import { CliError, EXIT } from '../lib/errors.mjs'
import { runScript } from '../lib/exec.mjs'

const silentLog = () => undefined

async function runCloudRunBuild(ctx, only = null) {
    const moduleUrl = pathToFileURL(path.join(packageRoot, 'scripts', 'build', 'build-cloudruns.mjs')).href
    const { buildCloudRuns } = await import(moduleUrl)
    try {
        return await buildCloudRuns({ silent: ctx.json, only })
    } catch (error) {
        throw new CliError(
            `云托管构建失败：${error instanceof Error ? error.message : String(error)}`,
            EXIT.BUILD,
            'E_BUILD',
        )
    }
}

/** 构建 cloudruns/* 云托管服务 */
export const cloudrunBuild = {
    summary: '构建 cloudruns/* 云托管服务产物（--only <name>）',
    async run(ctx, { flags }) {
        const only = readValue(flags, 'only')
        const onlyNames = only === null ? null : only.split(',').map((item) => item.trim()).filter(Boolean)
        const result = await runCloudRunBuild(ctx, onlyNames)
        emit(ctx, { command: 'cloudrun', action: 'build', ok: true, exitCode: EXIT.OK, data: result })
        log(ctx, '云托管构建完成')
        return EXIT.OK
    },
}

/** 校验 cloudruns 产物 */
export const cloudrunVerify = {
    summary: '校验 cloudruns 云托管产物三件套与语法',
    async run(ctx) {
        const moduleUrl = pathToFileURL(path.join(packageRoot, 'scripts', 'build', 'verify-cloudruns.mjs')).href
        const { verifyCloudRuns } = await import(moduleUrl)
        const result = verifyCloudRuns(ctx.json ? silentLog : (line) => process.stdout.write(`${line}\n`))
        if (!result.passed) {
            throw new CliError(
                `云托管产物自检未通过：失败 ${String(result.failed)} 项`,
                EXIT.BUILD,
                'E_BUILD',
                result,
            )
        }
        emit(ctx, { command: 'cloudrun', action: 'verify', ok: true, exitCode: EXIT.OK, data: result })
        log(ctx, '云托管产物自检通过')
        return EXIT.OK
    },
}

/** 部署 cloudruns 云托管服务 */
export const cloudrunDeploy = {
    summary: '部署 cloudruns 云托管服务（--only <name> / --dry-run / --skip-build；需先 tcb login）',
    async run(ctx, { flags }) {
        const only = readValue(flags, 'only')
        const onlyNames = only === null ? null : only.split(',').map((item) => item.trim()).filter(Boolean)
        if (!ctx.dryRun && !readFlag(flags, 'skip-build')) {
            await runCloudRunBuild(ctx, onlyNames)
        }
        const result = runScript(ctx, 'scripts/deploy/deploy-cloudruns.mjs', [
            ...(ctx.dryRun ? ['--dry-run'] : []),
            ...(only === null ? [] : ['--only', only]),
            ...(flags['env-id'] === undefined ? [] : ['--env-id', String(flags['env-id'])]),
        ], { timeoutMs: 600_000 })
        if (result.status !== EXIT.OK) {
            throw new CliError('云托管部署失败：请查看上方输出', EXIT.FAILURE, 'E_DEPLOY', {
                stdout: result.stdout,
                stderr: result.stderr,
            })
        }
        emit(ctx, {
            command: 'cloudrun',
            action: 'deploy',
            ok: true,
            exitCode: EXIT.OK,
            data: { stdout: result.stdout, stderr: result.stderr },
        })
        log(ctx, ctx.dryRun ? '云托管部署预演完成（未上传任何文件）' : '云托管部署完成')
        return EXIT.OK
    },
}

export const cloudrunCommand = {
    summary: '云托管独立子命令：build | verify | deploy',
    usage: 'cloudrun build|verify|deploy [--only <name>] [--dry-run] [--skip-build]',
    async run(ctx, { positionals, flags }) {
        const action = positionals[0]
        const command = action === 'build' ? cloudrunBuild
            : action === 'verify' ? cloudrunVerify
                : action === 'deploy' ? cloudrunDeploy
                    : null
        if (command === null) {
            throw new CliError('用法：cbf cloudrun build|verify|deploy', EXIT.USAGE, 'E_USAGE')
        }
        return command.run(ctx, { positionals, flags })
    },
}
