/**
 * 云函数平台上下文解析：把入口第二参数（平台 context）经官方 V4 parseContext 归一为运行时字段。
 * 复用约定：仅依赖官方 Node 顶层 parseContext 纯函数，不需要 app 实例；无 context 或解析失败时返回空对象，
 * 由入口工厂保证不因平台上下文异常而中断请求。
 * 关键约束：只保留字符串与数值型运行时字段，不把 environ/environment 等环境变量带入响应或日志；
 * 解析结果仅用于作用域注入，不覆盖入口生成的 requestId。
 */
import cloudbaseSdk from '@cloudbase/js-sdk'

/** 平台上下文解析结果：只取运行时元信息，值与 V4 parseContext 字段一致 */
export interface FunctionContext {
    readonly request_id?: string
    readonly memory_limit_in_mb?: number
    readonly time_limit_in_ms?: number
    readonly function_version?: string
    readonly function_name?: string
    readonly namespace?: string
}

/** 需要保留的字段白名单：排除 environ/environment 等敏感环境变量 */
const CONTEXT_KEYS = [
    'request_id',
    'memory_limit_in_mb',
    'time_limit_in_ms',
    'function_version',
    'function_name',
    'namespace',
] as const

/** 解析平台 context；无 context、非对象或官方抛错时返回空对象 */
export function parseFunctionContext(context: unknown): FunctionContext {
    if (typeof context !== 'object' || context === null) return {}
    try {
        const parsed: unknown = cloudbaseSdk.parseContext(context as Parameters<typeof cloudbaseSdk.parseContext>[0])
        if (typeof parsed !== 'object' || parsed === null) return {}
        const source: Record<string, unknown> = parsed as Record<string, unknown>
        const result: Record<string, unknown> = {}
        for (const key of CONTEXT_KEYS) {
            const value = source[key]
            if (typeof value === 'string' || typeof value === 'number') result[key] = value
        }
        return result
    } catch {
        return {}
    }
}
