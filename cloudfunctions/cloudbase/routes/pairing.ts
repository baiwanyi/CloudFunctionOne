/**
 * 配对码签发端点：由服务端 API Key 凭据保护，不暴露设备会话能力。
 * 复用约定：签发能力复用统一设备鉴权装配，响应使用 shared/envelope 的 V4 四字段包络；
 * 失败经 middleware 的安全副作用降级输出。
 * 关键约束：requestId 由入口作用域传入，保证签发响应与请求日志、链路追踪同一标识；
 * 不接收令牌、不返回原始异常、不写设备凭据；配对码只返回一次。
 */
import type { FunctionResponse } from '../../../packages/runtime/src/shared/envelope'
import type { CloudbaseScope } from '../middleware'
import { DeviceAuthError } from '../../../packages/device-auth/src'
import { runSideEffectDetached } from '../../../packages/runtime/src/middleware'
import { failResponse, okResponse } from '../../../packages/runtime/src/shared/envelope'
import { issuePairingCode } from '../lib/deviceAuth'

/** 签发响应 */
type IssuerEnvelope = FunctionResponse<{ code: string; expiresAt: number }>

/** 收窄设备分组 */
function readGroup(event: Record<string, unknown>): string {
    const group = event['group']
    if (typeof group !== 'string') return 'home'
    return /^[A-Za-z0-9_-]{1,32}$/u.test(group) ? group : 'home'
}

/** 由入口调用签发一次性配对码；requestId 取自作用域，与请求日志共用同一标识 */
export async function issuePairingCodeEvent(event: Record<string, unknown>, scope: CloudbaseScope): Promise<IssuerEnvelope> {
    try {
        const issued = await issuePairingCode(readGroup(event))
        return okResponse(scope.requestId, { code: issued.code, expiresAt: issued.expiresAt })
    } catch (error) {
        const errorCode = error instanceof DeviceAuthError ? error.code : 'INTERNAL'
        const errorName = error instanceof Error ? error.name : 'unknown'
        runSideEffectDetached('配对码签发', () => {
            console.log(JSON.stringify({ requestId: scope.requestId, action: 'pairingCode.issue', success: false, errorCode, errorName }))
        })
        return failResponse(scope.requestId, 'INTERNAL_ERROR', '配对码签发失败，请稍后重试')
    }
}
