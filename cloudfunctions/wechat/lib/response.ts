/**
 * 公众号函数响应契约：V4 四字段包络与原始内容的判别联合、业务错误类型与统一错误归一。
 * 复用约定：包络一律由 shared/envelope 构造；作用域计时来自入口工厂回填的单调起点。
 * 关键约束：业务错误走 HTTP 200 + code/message；仅输入、限频与网络失败用 4xx/5xx；
 * 原始内容载荷只承载 XML/纯文本/二进制，不得混入包络字段；action 只用于日志不进包络。
 */
import { MESSAGES } from './messages'
import type { NormalizedFailure } from '../../../packages/runtime/src/shared/error-normalizer'
import { type DispatchResult, HttpInputError, type RequestScopeBase } from '../../../packages/runtime/src/middleware'
import {
    failResponse, internalResponse, okResponse, type FunctionResponse,
} from '../../../packages/runtime/src/shared/envelope'
import { WechatApiError } from '../../../packages/wechat-mp/src'

/** 参与计时的作用域：startMono 由作用域工厂记录；retryAfterSeconds 由错误归一回填供响应头读取 */
export interface TimedScope extends RequestScopeBase {
    readonly startMono: number
    action: string
    retryAfterSeconds: number | null
}

/** 原始内容载荷：微信回调与二进制下载使用，交由入口的 render 钩子渲染 */
export interface RawPayload {
    readonly kind: 'raw'
    readonly status: number
    readonly body: string
    readonly contentType: string
    readonly headers?: Readonly<Record<string, string>>
    readonly isBase64Encoded?: boolean
}

/** 路由载荷：包络或原始内容二选一 */
export type WechatPayload = FunctionResponse<unknown> | RawPayload

/** 业务错误：输入校验、鉴权、账号状态等显式失败 */
export class WechatRequestError extends Error {
    readonly status: number
    readonly code: string
    readonly retryable: boolean
    readonly retryAfterSeconds: number | undefined

    constructor(status: number, code: string, message: string, retryable = false, retryAfterSeconds?: number) {
        super(message)
        this.name = 'WechatRequestError'
        this.status = status
        this.code = code
        this.retryable = retryable
        this.retryAfterSeconds = retryAfterSeconds
    }

    /** 跨 realm 安全判定：只校验形状，不依赖 instanceof */
    static is(error: unknown): error is WechatRequestError {
        if (typeof error !== 'object' || error === null) return false
        return 'name' in error && error.name === 'WechatRequestError'
            && 'status' in error && 'code' in error
    }
}

/** 判定原始内容载荷 */
export function isRawPayload(payload: WechatPayload): payload is RawPayload {
    return typeof payload === 'object' && payload !== null && 'kind' in payload && payload.kind === 'raw'
}

/** 组装成功响应：result 直接承载业务数据；action 仅作日志标记，不进包络 */
export function okResult<TData>(scope: TimedScope, data: TData, action: string | null = null): DispatchResult<WechatPayload> {
    void action
    return { status: 200, payload: okResponse(scope.requestId, data) }
}

/** 组装显式失败响应：code/message 进包络；retryable/retryAfterSeconds 仅供日志由调用方按错误读取 */
export function failResult(
    scope: TimedScope,
    status: number,
    code: string,
    message: string,
): DispatchResult<WechatPayload> {
    return {
        status,
        payload: failResponse(scope.requestId, code, message),
    }
}

/** 组装原始内容响应：状态码同时写入载荷，便于入口统一渲染 */
export function rawResult(
    status: number,
    body: string,
    contentType: string,
    options: { readonly headers?: Readonly<Record<string, string>>; readonly isBase64Encoded?: boolean } = {},
): DispatchResult<WechatPayload> {
    return {
        status,
        payload: {
            kind: 'raw',
            status,
            body,
            contentType,
            ...(options.headers === undefined ? {} : { headers: options.headers }),
            ...(options.isBase64Encoded === undefined ? {} : { isBase64Encoded: options.isBase64Encoded }),
        },
    }
}

/** 把微信域错误映射为状态码：输入 400、限频 429、网络 502，其余业务错误走 200 */
function statusOfWechatError(error: WechatApiError): number {
    if (error.kind === 'input') return 400
    if (error.kind === 'quota') return 429
    if (error.kind === 'network') return 502
    return 200
}

/** 统一错误归一：识别业务错误、请求错误与输入错误，其余落到 500 兜底 */
export function normalizeRouteError(
    error: unknown,
    scope: TimedScope,
    internalMessage: string,
): NormalizedFailure<WechatPayload> {
    if (WechatRequestError.is(error)) {
        // 仅可重试错误携带重试秒数，回填作用域供 resolveResponseHeaders 输出 Retry-After
        scope.retryAfterSeconds = error.retryable && typeof error.retryAfterSeconds === 'number'
            ? error.retryAfterSeconds
            : null
        return { status: error.status, payload: failResponse(scope.requestId, error.code, error.message) }
    }
    if (error instanceof HttpInputError) {
        return {
            status: error.status,
            payload: failResponse(scope.requestId, error.status === 405 ? 'METHOD_NOT_ALLOWED' : error.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST', error.message),
        }
    }
    if (isWechatApiError(error)) {
        return { status: statusOfWechatError(error), payload: failResponse(scope.requestId, error.code, error.message) }
    }
    return { status: 500, payload: internalResponse(scope.requestId, internalMessage) }
}

/** 收窄微信域错误：跨 realm 形状判定，对齐 WechatApiError.is */
function isWechatApiError(error: unknown): error is WechatApiError {
    return WechatApiError.is(error)
}

/** 构造 404 响应：路由未命中统一使用 */
export function notFoundResult(scope: TimedScope): DispatchResult<WechatPayload> {
    return failResult(scope, 404, 'NOT_FOUND', MESSAGES.notFound)
}
