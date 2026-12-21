/**
 * 公众号函数入口单元测试：健康检查、管理面鉴权、内容类型与未知路径分支。
 * 复用约定：直接调用入口并断言可观察结果；数据库由测试桩拒绝，验证降级分支不抛错。
 * 关键约束：管理面必须先鉴权再触库；错误分支仍返回四字段包络与安全响应头；
 * 健康检查在数据库不可用时仍返回 200，账号计数为 null。
 */
import { describe, expect, it } from 'vitest'
import { main } from '../../cloudfunctions/wechat/index'
import { WechatRequestError, normalizeRouteError } from '../../cloudfunctions/wechat/lib/response'
import type { HttpResponse } from '../../packages/runtime/src/middleware/http/types'
import type { FunctionResponse } from '../../packages/runtime/src/shared/envelope'
import type { TimedScope } from '../../cloudfunctions/wechat/lib/response'

/** 从响应体读取四字段包络 */
function readEnvelope(response: HttpResponse): FunctionResponse<Record<string, unknown>> {
    return JSON.parse(response.body) as FunctionResponse<Record<string, unknown>>
}

describe('公众号函数入口', () => {
    it('GET /wechat/health 返回 200 且数据库不可用时计数为 null', async () => {
        const response = await main({ httpMethod: 'GET', path: '/wechat/health', headers: {} })

        expect(response.statusCode).toBe(200)
        const body = readEnvelope(response)
        expect(body.code).toBeUndefined()
        const data = body.result
        expect(data?.['configReady']).toBe(true)
        expect(data?.['accountCount']).toBeNull()
        expect(response.headers['Strict-Transport-Security']).toContain('includeSubDomains')
    })

    it('管理面缺少 Bearer 时返回 401 且不触库', async () => {
        const response = await main({ httpMethod: 'GET', path: '/wechat/admin/accounts', headers: {} })

        expect(response.statusCode).toBe(401)
        const body = readEnvelope(response)
        expect(body.result).toBeUndefined()
        expect(body.code).toBe('AUTH_INVALID')
    })

    it('管理面 Bearer 错误时返回 401', async () => {
        const response = await main({
            httpMethod: 'GET',
            path: '/wechat/admin/accounts',
            headers: { authorization: 'Bearer wrong-key-wrong-key-wrong-key-wrong' },
        })

        expect(response.statusCode).toBe(401)
        expect(readEnvelope(response).code).toBe('AUTH_INVALID')
    })

    it('写操作使用非 JSON 内容类型时返回 415', async () => {
        const response = await main({
            httpMethod: 'POST',
            path: '/wechat/admin/accounts',
            headers: {
                authorization: `Bearer ${process.env['WECHAT_ADMIN_KEY'] ?? ''}`,
                'content-type': 'text/plain',
            },
            body: 'x',
        })

        expect(response.statusCode).toBe(415)
        expect(readEnvelope(response).code).toBe('CONTENT_TYPE_INVALID')
    })

    it('未知路径返回 404，预检请求返回 204 且无 body', async () => {
        const missing = await main({ httpMethod: 'GET', path: '/wechat/nope', headers: {} })
        expect(missing.statusCode).toBe(404)
        expect(readEnvelope(missing).code).toBe('NOT_FOUND')

        const preflight = await main({ httpMethod: 'OPTIONS', path: '/wechat/admin/accounts', headers: {} })
        expect(preflight.statusCode).toBe(204)
        expect(preflight.body).toBe('')
    })
})

describe('限流重试秒数回填', () => {
    const makeScope = (): TimedScope => ({
        requestId: 'req-1',
        startedAt: 0,
        clientIp: null,
        bodyBytes: 0,
        bodyDigest: '',
        startMono: 0,
        action: 'wechat/admin',
        retryAfterSeconds: null,
    })

    it('可重试错误回填重试秒数，供 Retry-After 头读取', () => {
        const scope = makeScope()
        const failure = normalizeRouteError(
            new WechatRequestError(429, 'RATE_LIMITED', '请求频繁', true, 7),
            scope,
            '内部错误',
        )

        expect(failure.status).toBe(429)
        expect(scope.retryAfterSeconds).toBe(7)
    })

    it('不可重试错误不回填重试秒数', () => {
        const scope = makeScope()
        normalizeRouteError(new WechatRequestError(400, 'BAD_REQUEST', '参数错误'), scope, '内部错误')

        expect(scope.retryAfterSeconds).toBeNull()
    })
})
