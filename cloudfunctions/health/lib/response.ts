/**
 * 健康检查响应组装：把健康数据与路由/异常失败统一包装成 V4 四字段包络。
 * 复用约定：包络构造全部委托 shared/envelope；作用域复用 lib/scope 的定义；
 * 成功响应只带 result 与 requestId，失败响应只带 code/message 与 requestId。
 * 关键约束：公开端点只回固定文案，不暴露原始异常 message；HttpInputError 的面向客户端文案与状态码必须保留。
 */
import type { DispatchResult } from '../../../packages/runtime/src/middleware'
import type { NormalizedFailure } from '../../../packages/runtime/src/shared/error-normalizer'
import type { HealthScope } from './scope'
import { HttpInputError } from '../../../packages/runtime/src/middleware'
import {
    failResponse, internalResponse, okResponse, type FunctionResponse,
} from '../../../packages/runtime/src/shared/envelope'

/** 健康检查对外数据形状：固定三项，新增字段须同步 api 契约说明 */
export interface HealthData {
    readonly serverTime: number
    readonly windowSeconds: number
    readonly isConfigReady: boolean
}

/** 健康检查响应：数据为固定形状，成功分支恒非空 */
export type HealthPayload = FunctionResponse<HealthData>

/** 组装成功响应：result 直接承载健康数据 */
export function okResult(scope: HealthScope, data: HealthData): DispatchResult<HealthPayload> {
    return { status: 200, payload: okResponse(scope.requestId, data) }
}

/** 组装路由失败响应：404 与 405 共用，错误码由调用方指定 */
export function routeFailure(
    scope: HealthScope,
    code: 'NOT_FOUND' | 'METHOD_NOT_ALLOWED',
    message: string,
): DispatchResult<HealthPayload> {
    return {
        status: code === 'NOT_FOUND' ? 404 : 405,
        payload: failResponse(scope.requestId, code, message),
    }
}

/**
 * 兜底包络构造：公开端点只回显固定文案，绝不暴露原始异常 message。
 * 输入类异常由中间件生成、消息本就可回显，保留其状态码与文案（413 体积超限走 PAYLOAD_TOO_LARGE）。
 */
export function buildFailure(scope: HealthScope, error: unknown): NormalizedFailure<HealthPayload> {
    if (error instanceof HttpInputError) {
        return {
            status: error.status,
            payload: failResponse(scope.requestId, error.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST', error.message),
        }
    }
    return { status: 500, payload: internalResponse(scope.requestId, '健康检查异常') }
}
