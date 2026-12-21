/**
 * V4 云函数统一响应包络：固定四字段 {code, message, result, requestId}。
 * 复用约定：三个内置函数共用本模块的构造器，成功响应带 result、失败响应带 code/message；
 * 关键约束：result 直接承载业务数据，不得再包一层四字段（避免 result.result 双重嵌套）；
 * 成败由 HTTP statusCode 与 code 字段共同表达，不输出 ok/action/meta/errcode/retryable 等扩展字段。
 */

/** V4 四字段包络：成功带 result，失败带 code/message */
export interface FunctionResponse<TResult = unknown, TCode extends string = string> {
    readonly code?: TCode
    readonly message?: string
    readonly result?: TResult
    readonly requestId: string
}

/** 错误形状：供错误归一与设备鉴权等域复用的最小结构 */
export interface FunctionError<TCode extends string = string> {
    readonly code: TCode
    readonly message: string
}

/** 构造成功响应：只带 result 与 requestId */
export function okResponse<TResult>(requestId: string, result: TResult): FunctionResponse<TResult> {
    return { requestId, result }
}

/** 构造失败响应：只带 code/message 与 requestId */
export function failResponse<TCode extends string = string>(
    requestId: string,
    code: TCode,
    message: string,
): FunctionResponse<never, TCode> {
    return { requestId, code, message }
}

/** 构造顶层异常兜底：错误码固定 INTERNAL_ERROR，不携带内部细节 */
export function internalResponse(requestId: string, message: string): FunctionResponse<never, 'INTERNAL_ERROR'> {
    return failResponse(requestId, 'INTERNAL_ERROR', message)
}
