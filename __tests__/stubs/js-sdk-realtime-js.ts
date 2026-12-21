/**
 * 单元测试用的 realtime-js 子路径桩：只在 vitest 的 alias 下生效。
 * 复用约定：提供 cloudsdkone 根 barrel 加载所需的运行时导出，避免 alias 把子路径劫持到主包桩；
 * 测试不建立真实实时连接，postgresChangesFilter 仅返回可编程的过滤描述。
 * 关键约束：导出名与官方 realtime-js 运行时导出保持一致，缺失会导致 barrel 加载期报错。
 */

/** Realtime 频道状态枚举 */
export const REALTIME_CHANNEL_STATES = {
    CLOSED: 'closed',
    ERROR: 'error',
    JOINED: 'joined',
    JOINING: 'joining',
    LEAVING: 'leaving',
} as const

/** Realtime 监听类型枚举 */
export const REALTIME_LISTEN_TYPES = {
    BROADCAST: 'broadcast',
    PRESENCE: 'presence',
    POSTGRES_CHANGES: 'postgres_changes',
} as const

/** Postgres 变更监听事件枚举 */
export const REALTIME_POSTGRES_CHANGES_LISTEN_EVENT = {
    ALL: '*',
    INSERT: 'INSERT',
    UPDATE: 'UPDATE',
    DELETE: 'DELETE',
} as const

/** Presence 监听事件枚举 */
export const REALTIME_PRESENCE_LISTEN_EVENTS = {
    SYNC: 'sync',
    JOIN: 'join',
    LEAVE: 'leave',
} as const

/** 订阅状态枚举 */
export const REALTIME_SUBSCRIBE_STATES = {
    SUBSCRIBED: 'SUBSCRIBED',
    TIMED_OUT: 'TIMED_OUT',
    CLOSED: 'CLOSED',
    CHANNEL_ERROR: 'CHANNEL_ERROR',
} as const

/** 注册实时能力：测试环境为空操作 */
export function registerRealtimeJs(): void {}

/** 构造 Postgres 变更过滤器描述 */
export function postgresChangesFilter(params: Record<string, unknown>): Record<string, unknown> {
    return params
}
