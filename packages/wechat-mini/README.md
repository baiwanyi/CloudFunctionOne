# 微信小程序域包（`cloudfunctionone/wechat-mini`）

微信小程序服务端接口源码包：能力白名单、固定官方域名的 HTTP 客户端、错误归一与 access_token 管理。零第三方运行时依赖，错误类型、错误码归一与令牌策略复用 `packages/wechat-mp`。

包内不读取 `process.env`、不访问数据库；存储适配器、令牌加解密编解码器与客户端由调用方注入。

## 接入方式

```ts
import {
    createAccessTokenManager,
    createMiniWechatClient,
    WechatApiError,
} from 'cloudfunctionone/wechat-mini'
```

函数内按相对路径导入：`packages/wechat-mini/src`。

## 能力白名单

| 能力名 | 方法 | 路径 | 说明 |
|--------|------|------|------|
| `token.normal` | GET | `/cgi-bin/token` | 获取普通接口调用凭据 |
| `token.stable` | POST | `/cgi-bin/stable_token` | 获取稳定版调用凭据 |
| `security.msgSecCheck` | POST | `/wxa/msg_sec_check` | 文本内容安全检测 |
| `security.mediaCheckAsync` | POST | `/wxa/media_check_async` | 异步媒体内容安全检测 |
| `message.subscribe.send` | POST | `/cgi-bin/message/subscribe/send` | 发送订阅消息 |
| `message.custom.send` | POST | `/cgi-bin/message/custom/send` | 发送客服消息 |
| `message.custom.typing` | POST | `/cgi-bin/message/custom/typing` | 发送客服输入状态 |
| `wxacode.getUnlimited` | POST | `/wxa/getwxacodeunlimit` | 获取不限制的小程序码（二进制） |
| `wxacode.get` | POST | `/wxa/getwxacode` | 获取小程序码（二进制） |
| `urlscheme.generate` | POST | `/wxa/generatescheme` | 生成 URL Scheme |
| `urllink.generate` | POST | `/wxa/generate_urllink` | 生成 URL Link |

新增接口只改 `src/capabilities.ts` 的能力表；域名固定为 `MINI_API_BASE_URL = 'https://api.weixin.qq.com'`，调用方不能传入任意 URL。能力查询 API：`listMiniCapabilityNames()` 列出全部、`getMiniCapability(name)` 按名取声明（未登记返回 `null`）、`isMiniCapabilityName(name)` 类型守卫。

## 客户端

```ts
const client = createMiniWechatClient({ timeoutMs: 15_000 })
const result = await client.call({ capability: 'security.msgSecCheck', accessToken, params })
```

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `createMiniWechatClient(options?)` | `MiniWechatClientOptions`（`timeoutMs?`、`fetchImpl?`） | `MiniWechatClient` | 创建客户端，可安全跨请求复用 |
| `client.call(options)` | `MiniWechatCallOptions`（`capability`、`accessToken?`、`params?`） | `Promise<MiniWechatCallResult>` | 按能力表发起一次调用 |

- 超时 100–60000 毫秒，缺省 10 秒；`redirect: 'error'` 防止 query 中的 access_token 随重定向泄露。
- `access_token` 始终注入 **URL 查询串**（`query['access_token']`），与请求体形态无关：`query` 能力把 `params` 拼查询串，`json` 能力以 JSON 提交 `params`，`raw` 能力按 content-type 返回二进制。
- 查询串参数只接受字符串、数字与布尔值；对象与数组必须由能力声明为 JSON body。
- 需 token 的能力缺少 `accessToken` 时抛 `WECHAT_TOKEN_MISSING`。
- 错误统一为 `WechatApiError`：网络失败 `WECHAT_NETWORK_ERROR`、HTTP 失败 `WECHAT_HTTP_ERROR`、errcode 归一使用 `fromErrcode`（令牌失效 `WECHAT_TOKEN_INVALID` 可重试、配额 `WECHAT_RATE_LIMITED` 等待 60 秒、权限 `WECHAT_UNAUTHORIZED` 不可重试）。

## access_token 管理

`createAccessTokenManager(options: AccessTokenManagerOptions)` 返回 `AccessTokenManager`，暴露 `get({ force? })`、`readState()`、`invalidate()`：

| 成员 | 签名 | 用途 |
|---|---|---|
| `get` | `(options?: { force?: boolean }) => Promise<string>` | 取得可用 token；force 时跳过缓存强制刷新 |
| `readState` | `() => Promise<AccessTokenState>` | 读取令牌状态，不含明文 |
| `invalidate` | `() => Promise<void>` | 主动失效：清本地缓存并把到期时间归零，保留旧密文供降级 |

- `options` 含 `appId`、`appSecret`、`store`、`codec`、`client`。
- `store` 实现 `get / insert / updateWhereLt / update`；`pg` 侧可直接用 `createPgAccessTokenStore(kv, namespace)`。
- `codec` 实现 `seal / open`；令牌只以密文落库，明文不出管理器。
- 使用稳定版接口取 token；刷新前以 `insert + updateWhereLt(lockUntil < now)` 抢占分布式锁，同一 appId 同一时刻仅一个实例刷新。
- 刷新失败累加 `failCount` 并以指数退避时长占锁（`refreshBackoffMs`），有旧凭据时降级返回旧值，无旧凭据时抛出错误；退避期间不再请求上游。
- 本地进程内缓存 5 秒（`LOCAL_CACHE_TTL_MS`），权威值在存储；`invalidate()` 除归零到期时间外还清除本地缓存（`cache.invalidate`），仍保留旧密文供降级。

## 回调协议

通用微信回调协议（供消息推送、内容安全异步结果与虚拟支付回调共用）：

| 导出 | 说明 |
|------|------|
| `assertCallbackTimestamp(timestamp, windowSeconds, nowSeconds?)` | 校验时间戳为整数秒且在窗口内；非法抛 `WechatApiError(CALLBACK_TIMESTAMP_INVALID)`，`windowSeconds` 非正数抛 `Error` |
| `verifyPlainCallbackSignature(options: PlainCallbackVerifyOptions)` | 时间戳窗口 → `signature` 常量时间校验；失败抛 `CALLBACK_SIGNATURE_INVALID` |
| `decryptSignedCallback(options: EncryptedCallbackOptions)` | 时间戳窗口 → `msg_signature` 校验 → AES 解密并校验 appid；`encrypt` 为空抛 `CALLBACK_BODY_INVALID`，解密失败抛 `CALLBACK_DECRYPT_FAILED` |
| 原语重导出 | `computeSignature`、`computeMsgSignature`、`isSameSignature`、`verifySignature`、`verifyMsgSignature`、`decryptMessage`、`encryptMessage`、`parseXml`，类型 `MsgCryptConfig`、`XmlLimits` |

`windowSeconds` 必须显式传入；`nowSeconds` 仅用于测试注入，缺省取当前时间（秒）。

## 业务方法

`createMiniWechatApi(options: MiniWechatApiOptions)`（含 `client`、`tokens`）返回 `MiniWechatApi` 方法集合：参数校验先于取令牌与请求，只按白名单组装字段，不把上游原始载荷透出。

| 方法 | 对应能力 | 说明 |
|------|----------|------|
| `msgSecCheck(input)` | `security.msgSecCheck` | 文本内容检测（v2，内容 ≤2500 字符）；返回 `{ suggest, label, traceId }` |
| `mediaCheckAsync(input)` | `security.mediaCheckAsync` | 异步媒体检测（http/https 媒体 URL，类型 1 图片 / 2 音频）；返回 `{ traceId }`，审核结果经消息推送到达 |
| `sendSubscribeMessage(input)` | `message.subscribe.send` | 发送订阅消息（模板 ID、data、page、state、lang）；成功返回 `void` |
| `getUnlimitedQrcode(input)` | `wxacode.getUnlimited` | 获取不限制小程序码（scene ≤32 字符、page 不以 `/` 开头、width 280–1280）；返回 `{ image, contentType }` |
| `sendCustomMessage(input)` | `message.custom.send` | 客服消息：`{ type: 'text', openid, content }` 或 `{ type: 'miniprogrampage', openid, title, pagepath, thumbMediaId }`；成功返回 `void` |

## 类型索引

| 类型 | 字段 |
|---|---|
| `MiniCapabilityName` | `keyof typeof CAPABILITY_TABLE`，能力名联合 |
| `MiniCapabilitySpec` | `method`、`path`、`body`、`requiresToken`、`raw?`、`credential?`、`description` |
| `MiniWechatMethod` | `'GET' \| 'POST'` |
| `MiniWechatBodyKind` | `'none' \| 'query' \| 'json'` |
| `MiniWechatCallOptions` | `capability`、`accessToken?`、`params?` |
| `MiniWechatCallResult` | `payload`、`raw`、`contentType` |
| `MiniWechatClient` | `call(options)` |
| `MiniWechatClientOptions` | `timeoutMs?`、`fetchImpl?` |
| `MiniWechatFetch` | `(input, init?) => Promise<Response>` |
| `AccessTokenCodec` | `seal(plain)`、`open(cipher)` |
| `AccessTokenManagerOptions` | `appId`、`appSecret`、`store`、`codec`、`client` |
| `AccessTokenState` | `expiresAt`、`stale`、`failCount`、`hasToken` |
| `AccessTokenManager` | `get`、`readState`、`invalidate` |
| `AccessTokenStore` | 从 `cloudsdkone/contracts` 重导出，含 `get / insert / updateWhereLt / update` |
| `PlainCallbackVerifyOptions` | `config`、`signature?`、`timestamp?`、`nonce?`、`windowSeconds`、`nowSeconds?` |
| `EncryptedCallbackOptions` | `config`、`msgSignature?`、`timestamp?`、`nonce?`、`encrypt`、`windowSeconds`、`nowSeconds?` |
| `SecCheckScene` | `1 \| 2 \| 3 \| 4`（资料 / 评论 / 论坛 / 社交日志） |
| `SecCheckSuggest` | `'pass' \| 'review' \| 'risky'` |
| `MsgSecCheckInput` | `content`、`openid`、`scene`、`title?`、`nickname?`、`signature?` |
| `MsgSecCheckResult` | `suggest`、`label`、`traceId` |
| `MediaCheckAsyncInput` | `mediaUrl`、`mediaType`（1/2）、`openid`、`scene` |
| `MediaCheckAsyncResult` | `traceId` |
| `SubscribeMessageInput` | `openid`、`templateId`、`data`、`page?`、`state?`、`lang?` |
| `UnlimitedQrcodeInput` | `scene`、`page?`、`envVersion?`、`width?`、`checkPath?`、`autoColor?`、`lineColor?`、`isHyaline?` |
| `UnlimitedQrcodeResult` | `image`、`contentType` |
| `CustomMessageInput` | 判别联合：`text`（openid/content）或 `miniprogrampage`（openid/title/pagepath/thumbMediaId） |
| `MiniWechatApi` | `msgSecCheck`、`mediaCheckAsync`、`sendSubscribeMessage`、`getUnlimitedQrcode`、`sendCustomMessage` |
| `MiniWechatApiOptions` | `client`、`tokens` |
| 从 wechat-mp 重导出 | `fromErrcode`、`isTokenInvalidCode`、`messageOfErrcode`、`WechatApiError`、`WechatApiErrorInit`、`WechatFailureKind`、`isTokenFresh`、`nextExpiresAt`、`refreshBackoffMs`、`TOKEN_LOCK_MS`、`TOKEN_SAFETY_MS` |
