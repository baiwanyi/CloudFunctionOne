# 微信公众号网关（`cloudfunctions/wechat`）

> 当前实现说明。接口路径以 `packages/wechat-mp/src/capabilities.ts` 和各 `routes/*.ts` 为准；响应遵循 V4 四字段包络。

## 1. 定位与边界

- 单个 Web 函数挂载 `/wechat`，网关开启路径透传。
- 承载管理面、代理面、微信回调和设备会话代理，共用账号与令牌缓存。
- `packages/wechat-mp` 只提供微信 API 能力表、协议解析、加解密、回复渲染与纯逻辑；不读取环境变量、不访问数据库、不引用云函数目录。
- `cloudfunctions/wechat` 负责配置、鉴权、存储、令牌与审计编排；runtime 只提供通用 HTTP、安全头、守卫链和双出口。
- JSON 响应使用 `{ code, message, result, requestId }`，`result` 直接承载业务数据；XML、纯文本和二进制走原始出口。

## 2. 入口与结构

| 位置 | 职责 |
|---|---|
| `cloudfunctions/wechat/index.ts` | 补回 `/wechat` 路径前缀后调用 `defineFunction`，装配路由、`render`、`normalizeError` 和完成钩子 |
| `cloudfunctions/wechat/function.config.ts` | 函数配置：HTTP `/wechat`、Node.js 24.11、1024 MB / 60 s、环境变量声明 |
| `cloudfunctions/wechat/routes/index.ts` | 汇总 health、admin、callback、proxy、能力分组路由；具体路径以各 `routes/*.ts` 为准 |
| `cloudfunctions/wechat/middleware/` | 作用域、管理面/回调面守卫、设备会话守卫和原始响应渲染 |
| `cloudfunctions/wechat/lib/config.ts` | 唯一读取 `process.env` 的位置 |
| `cloudfunctions/wechat/lib/constants.ts` | 集合名、保留期、限流与体积上限的集中声明 |
| `cloudfunctions/wechat/lib/` | 账号、令牌、回调、回复、审计、清理、设备代理、存储、加密与错误归一 |
| `packages/wechat-mp/src/` | 能力表、客户端、错误分类、令牌参数、关键字规则、协议与被动回复 |

## 3. 路由概览

| 入口 | 路径 | 鉴权 | 响应 |
|---|---|---|---|
| 健康检查 | `/wechat/health` | 无 | V4 JSON |
| 管理面 | `/wechat/admin/**` | Bearer 管理密钥 | V4 JSON |
| 代理面 | `/wechat/api/{account}/**` | Bearer 管理密钥 | V4 JSON；二进制能力返回原始内容 |
| 微信回调 | `/wechat/callback/{account}` | 微信签名与可选 IP 白名单 | 纯文本或 XML |
| 设备会话代理 | `/wechat/proxy/**` | cloudbase 会话 Bearer | V4 JSON |

管理面包含账号、令牌、回复规则、事件、审计与批量重加密；代理面通过 `/wechat/api/{account}/call` 调用能力白名单，并提供菜单、消息、素材、评论、发布、用户、数据统计等语义化分组。设备代理包含凭据保存、账号同步和动作调用；动作名必须映射到能力白名单，未知动作为 `ACTION_UNKNOWN`。

## 4. 鉴权与安全

- 管理密钥支持双槽轮换，使用常量时间比较；可选来源白名单，写操作要求 `Content-Type: application/json`。
- 管理面限流为单密钥 20 qps / 突发 40；回调面按来源 IP 10 qps / 突发 20，并按单用户 60 次/分钟限频。
- 回调签名按字段字典序计算 SHA1，时间戳允许 5 分钟偏移；安全模式解密后校验 AppID。
- 设备会话代理校验 cloudbase 会话和 `cloudbase/*` 动作授权，降级设备禁止写操作。
- AppSecret、EncodingAESKey 与令牌使用 AES-256-GCM 加密落库，主密钥双槽轮换；响应只返回掩码，日志不记录明文。
- 微信接口域名限定为官方地址或本地回环；调用方不能传入 URL，客户端不跟随重定向。
- XML 解析拒绝 `DOCTYPE` 与实体声明，限制总长 64 KiB、嵌套 5 层、节点 200、单文本 16 KiB；规则匹配不支持正则。
- 素材上传使用 JSON + base64，原始字节上限 6 MiB；获取素材与二维码默认返回元信息，`?raw=1` 返回二进制。

## 5. 调用与响应

- `capability` 必须来自 `capabilities.ts`；参数只能进入白名单允许的 query、JSON 或 multipart 字段，令牌由服务端注入。
- 标记 `credential: true` 的能力不允许通过通用代理入口调用。
- 成功响应只带 `requestId` 与 `result`；失败响应只带 `requestId`、`code`、`message`。`ok`、`action`、`meta`、`errcode`、`retryable` 不进入包络。
- 业务错误走 HTTP 200；输入错误 400、限频错误 429、网络错误 502、未识别异常 500。
- `renderRawResponse` 与入口 `render` 钩子负责 XML、纯文本和二进制输出；钩子异常时回落 500 + 四字段包络。

## 6. 账号与令牌

- 账号别名 2–32 位小写字母、数字、下划线或连字符；AppID 为 `wx` 加 16 位十六进制。
- 账号解析先按别名、再按 AppID；停用账号返回 `ACCOUNT_DISABLED`。
- 令牌分两层：进程内缓存 5 秒，`wx_tokens` 文档为跨实例权威；提前 5 分钟视为过期。
- 刷新使用数据库 CAS 锁，锁 15 秒；失败退避 `min(60s, 2^failCount)`，未抢锁等待最多 3 次、每次 300 ms。
- 刷新失败优先返回旧令牌；令牌失效码触发一次强制刷新与原请求重放。
- `WECHAT_TOKEN_MODE` 在 `stable` / `normal` 间显式切换，当前没有令牌熔断或自动回落。

## 7. 回调与回复

- GET 验签通过后原样返回 `echostr`，响应类型为 `text/plain`。
- POST 流程：验签 → 安全模式解密 → 限频 → 幂等落库 → 规则匹配 → 被动回复 → 审计。
- 幂等键为 `msg_{MsgId}` 或 `evt_{sha256(from|createTime|event|eventKey)[0:32]}`；重复推送直接返回 `success`。
- 规则匹配顺序为 `exact`、最长 `prefix`、最长 `contains`，无正则与通配默认规则；仅文本与订阅消息进入回复决策。
- 回复渲染支持文本、图片、语音、视频、音乐、图文和转人工客服；文本上限 2048 字节，图文 1–10 条。
- 回调链路不做素材下载或第三方长耗时调用。

## 8. 存储与审计

| 集合 | 说明 |
|---|---|
| `wx_accounts` | 账号档案与加密凭据 |
| `wx_tokens` | 令牌密文、到期时间、锁与失败计数 |
| `wx_replies` | 关键字规则 |
| `wx_events` | 回调事件，30 天保留 |
| `wx_audit_logs` | 调用审计，30 天保留 |
| `wx_users` | 用户最近互动 |
| `wx_meta` | 平台元数据 |

设备会话代理复用 `cb_sessions` 与 `cb_clients`。入口完成钩子同步写结构化日志和审计，并保证返回前落库；审计写入失败经安全降级处理。V4 包络没有 `errcode`，审计字段恒为 `null`。过期数据由 `expireAt` 条件删除治理。

## 9. 环境与验证

必填环境变量：`CLOUDBASE_REGION`、`CLOUDBASE_ENV_ID`、`CLOUDBASE_APIKEY`、`WECHAT_MASTER_KEY`、`WECHAT_ADMIN_KEY`。

可选环境变量：`WECHAT_MASTER_KEY_NEXT`、`WECHAT_ADMIN_KEY_NEXT`、`WECHAT_TOKEN_MODE`、`WECHAT_REQUEST_TIMEOUT_MS`、`WECHAT_API_BASE`、`WECHAT_ALLOWED_CIDRS`、`WECHAT_CALLBACK_ALLOWED_CIDRS`。

```bash
pnpm run cbf types
pnpm run check:standards
pnpm run typecheck
pnpm test
pnpm run build
pnpm run verify:bundle
pnpm run cbf smoke --only wechat
```

相关文档：[`README.md`](../README.md)（部署、集合、运维、测试与门禁）、[`middleware-security.md`](./middleware-security.md)、[`CHANGELOG.md`](../CHANGELOG.md)。
