/**
 * 设备链路冒烟（cbf smoke --device）的 V4 包络回归测试。
 * 复用约定：通过替换全局 fetch 注入预设响应，不连真实网关；runDeviceFlow 由 CLI lib 直接导入。
 * 关键约束：断言只检查步骤通过标志与展示文本，不输出也不断言令牌明文；覆盖成功包络、
 * 失败包络错误码读取、旧六字段包络被拒三类场景。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

interface MockResponse {
    readonly status: number
    readonly body: unknown
}

/** 构造一条 V4 成功包络 */
function okEnvelope(result: unknown): Record<string, unknown> {
    return { requestId: 'req-1', result }
}

/** 构造一条 V4 失败包络 */
function failEnvelope(code: string, message: string): Record<string, unknown> {
    return { requestId: 'req-1', code, message }
}

/** 按调用顺序注入 fetch 响应，超出序列时复用最后一条 */
function stubFetch(responses: readonly MockResponse[]): void {
    let index = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
        const current = responses[Math.min(index, responses.length - 1)]
        index += 1
        return {
            status: current?.status ?? 200,
            text: async () => JSON.stringify(current?.body ?? {}),
        }
    }))
}

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('设备链路冒烟 V4 包络', () => {
    it('全链路成功包络下九步全部通过', async () => {
        const { runDeviceFlow } = await import('../../packages/cli/src/lib/device-flow.mjs')
        stubFetch([
            { status: 200, body: okEnvelope({ code: 'ABCD1234', expiresAt: 1 }) },
            { status: 200, body: okEnvelope({ clientId: 'c1', clientSecret: 's1', accountHints: [] }) },
            { status: 200, body: okEnvelope({ sessionToken: 'st1', sessionExpiresIn: 3600, refreshToken: 'rt1', refreshExpiresIn: 7200 }) },
            { status: 200, body: okEnvelope({ devices: [{ clientId: 'c1', activeSessions: 1 }], cursor: null }) },
            { status: 200, body: okEnvelope({ sessionToken: 'st2', sessionExpiresIn: 3600, refreshToken: 'rt2', refreshExpiresIn: 7200 }) },
            { status: 200, body: okEnvelope({ sessionToken: 'st2', sessionExpiresIn: 3600, refreshToken: 'rt2', refreshExpiresIn: 7200 }) },
            { status: 200, body: okEnvelope({ devices: [{ clientId: 'c1', activeSessions: 1 }], cursor: null }) },
            { status: 200, body: okEnvelope({ revokedClientId: 'c1' }) },
            { status: 401, body: failEnvelope('AUTH_INVALID', '会话已失效') },
        ])
        const result = await runDeviceFlow({ base: 'https://example.com', apiKey: 'key', group: 'g' })
        expect(result.steps).toHaveLength(9)
        expect(result.isAllPassed).toBe(true)
        for (const step of result.steps) {
            expect(step.isOk).toBe(true)
        }
    })

    it('签发返回旧六字段包络时第一步失败并中止', async () => {
        const { runDeviceFlow } = await import('../../packages/cli/src/lib/device-flow.mjs')
        stubFetch([
            {
                status: 200,
                body: { ok: true, requestId: 'req-1', action: 'pairingCode.issue', data: { code: 'ABCD1234' }, error: null, meta: {} },
            },
        ])
        const result = await runDeviceFlow({ base: 'https://example.com', apiKey: 'key', group: 'g' })
        expect(result.isAllPassed).toBe(false)
        expect(result.steps).toHaveLength(1)
        expect(result.steps[0]?.name).toBe('签发配对码')
        expect(result.steps[0]?.isOk).toBe(false)
    })

    it('吊销后会话失效步骤展示失败包络的顶层 code', async () => {
        const { runDeviceFlow } = await import('../../packages/cli/src/lib/device-flow.mjs')
        stubFetch([
            { status: 200, body: okEnvelope({ code: 'ABCD1234', expiresAt: 1 }) },
            { status: 200, body: okEnvelope({ clientId: 'c1', clientSecret: 's1', accountHints: [] }) },
            { status: 200, body: okEnvelope({ sessionToken: 'st1', sessionExpiresIn: 3600, refreshToken: 'rt1', refreshExpiresIn: 7200 }) },
            { status: 200, body: okEnvelope({ devices: [{ clientId: 'c1', activeSessions: 1 }], cursor: null }) },
            { status: 200, body: okEnvelope({ sessionToken: 'st2', sessionExpiresIn: 3600, refreshToken: 'rt2', refreshExpiresIn: 7200 }) },
            { status: 200, body: okEnvelope({ sessionToken: 'st2', sessionExpiresIn: 3600, refreshToken: 'rt2', refreshExpiresIn: 7200 }) },
            { status: 200, body: okEnvelope({ devices: [{ clientId: 'c1', activeSessions: 1 }], cursor: null }) },
            { status: 200, body: okEnvelope({ revokedClientId: 'c1' }) },
            { status: 401, body: failEnvelope('AUTH_INVALID', '会话已失效') },
        ])
        const result = await runDeviceFlow({ base: 'https://example.com', apiKey: 'key', group: 'g' })
        const last = result.steps[result.steps.length - 1]
        expect(last?.name).toBe('吊销后会话失效')
        expect(last?.detail).toContain('code=AUTH_INVALID')
    })
})
