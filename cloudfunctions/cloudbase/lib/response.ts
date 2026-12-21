/**
 * 云开发统一云函数的请求作用域与响应组装：把两条 HTTP 路由共用的作用域与
 * 成功/失败包络与异常归一收敛到一处，避免四字段包络口径在多处漂移。
 * 复用约定：作用域基础字段来自 middleware 的 createBaseScope；包络一律委托 shared/envelope 构造；
 * 错误归一识别 middleware 的 DeviceAuthError / HttpInputError，其余统一为可配置的通用 500 文案。
 * 关键约束：action 只用于作用域与日志，不进入 V4 四字段响应；二次兜底由调用方独立构造常量包络，
 * 不复用 mapError 的实现；本模块不读配置、不执行业务，只做形状收窄与包络组装。
 */
import type { NormalizedFailure } from '../../../packages/runtime/src/shared/error-normalizer'
import { type AuthContext, DeviceAuthError } from '../../../packages/device-auth/src'
import { HttpInputError, createBaseScope, type DispatchResult, type RequestScopeBase, type ScopeSeed } from '../../../packages/runtime/src/middleware'
import {
    failResponse, internalResponse, okResponse, type FunctionResponse,
} from '../../../packages/runtime/src/shared/envelope'

/** 路由作用域：在中间件公共字段之上携带客户端标识、动作名与已完成的鉴权结果 */
export interface RouteScope extends RequestScopeBase {
    clientId: string | null
    account: string | null
    action: string
    /** 鉴权结果：由路由级守卫回填，签名通道与会话通道二选一 */
    auth: AuthContext | null
}

/** 路由响应包络：错误码为本函数自定义字符串集合 */
export type RoutePayload<TData> = FunctionResponse<TData>

/** 创建路由作用域：公共字段委托中间件工厂，业务字段给确定性初值 */
export function createRouteScope(seed: ScopeSeed, action: string): RouteScope {
    return { ...createBaseScope(seed), clientId: null, account: null, action, auth: null }
}

/** 组装成功响应：result 直接承载业务数据；action 仅作调用侧语义标记，不进包络 */
export function okResult<TData>(
    scope: RequestScopeBase,
    action: string | null,
    data: TData,
): DispatchResult<RoutePayload<TData>> {
    void action
    return { status: 200, payload: okResponse(scope.requestId, data) }
}

/** 组装显式失败响应：404/405/401 等业务判定分支；action 不进包络 */
export function failResult<TData>(
    scope: RequestScopeBase,
    action: string | null,
    status: number,
    code: string,
    message: string,
): DispatchResult<RoutePayload<TData>> {
    void action
    return {
        status,
        payload: failResponse(scope.requestId, code, message),
    }
}

/** 异常归一：鉴权与输入错误保留状态码，其余以调用方给出的文案归为 500 */
export function normalizeRouteError<TData>(
    error: unknown,
    scope: RequestScopeBase,
    action: string,
    internalMessage: string,
): NormalizedFailure<RoutePayload<TData>> {
    void action
    if (DeviceAuthError.is(error)) {
        return {
            status: error.status,
            payload: failResponse(scope.requestId, error.code, error.message),
        }
    }
    if (error instanceof HttpInputError) {
        return {
            status: error.status,
            payload: failResponse(scope.requestId, error.status === 405 ? 'METHOD_NOT_ALLOWED' : error.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST', error.message),
        }
    }
    return { status: 500, payload: internalResponse(scope.requestId, internalMessage) }
}
