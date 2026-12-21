# wechat 云函数

微信公众号中转服务：多账号凭证管理、服务端 API 代理、消息与事件回调、关键字被动回复、设备会话代理。单一 Web 函数挂载 `/wechat`，由部署命令创建并透传子路径。

实现边界、安全设计与令牌策略见 [`docs/wechat-gateway.md`](../../docs/wechat-gateway.md)。

## 形态与配置

| 项 | 值 |
|---|---|
| 形态 | HTTP（Web 函数），网关路由 `/wechat`，`enablePathTransmission: true` |
| 触发 | `function.config.ts` 的 `{ type: 'http', path: '/wechat' }` |
| 运行时 | Node.js 24.11，1024 MB / 60 s |
| 数据库 | CloudBase NoSQL，集合前缀 `wx_` |

必填环境变量：`CLOUDBASE_ENV_ID`、`CLOUDBASE_REGION`、`CLOUDBASE_APIKEY`、`WECHAT_MASTER_KEY`、`WECHAT_ADMIN_KEY`。
可选环境变量：`WECHAT_MASTER_KEY_NEXT`、`WECHAT_ADMIN_KEY_NEXT`、`WECHAT_TOKEN_MODE`、`WECHAT_REQUEST_TIMEOUT_MS`、`WECHAT_API_BASE`、`WECHAT_ALLOWED_CIDRS`、`WECHAT_CALLBACK_ALLOWED_CIDRS`。

`WECHAT_MASTER_KEY` 为 32 字节 base64，用于加密 AppSecret、EncodingAESKey 与接口调用凭据；`WECHAT_ADMIN_KEY` 为管理面 Bearer 密钥，长度不低于 32 位。

## 通用约定

- 下文路径均省略 `/wechat` 前缀；完整 URL 形如 `https://<env>.service.tcloudbase.com/wechat/admin/accounts`。
- `{account}` 可填账号别名或 AppID；代理面要求账号处于 `active` 状态。
- 管理面与代理面使用 `Authorization: Bearer <WECHAT_ADMIN_KEY>`；设备代理使用 cloudbase 会话 Bearer；回调使用微信签名。
- 写操作要求 `Content-Type: application/json`；只读端点不要求 JSON 内容类型。
- JSON 响应为 V4 四字段包络：成功返回 `{ requestId, result }`，失败返回 `{ requestId, code, message }`。`ok`、`action`、`meta`、`errcode`、`retryable` 不进入包络。
- **失败语义（重要）**：业务失败（参数校验、鉴权、账号状态、微信接口 `errcode` 业务错误）统一返回 **HTTP 200 + `code`/`message`**，仅输入体积超限（413）、限频（429）、网络/上游 HTTP 失败（502）等才用非 2xx。消费端必须裸 HTTP 直连并**自行解析包络的 `code` 字段**判定成败，不得仅凭 HTTP 状态码判断。
- **禁止用 SDK `callFunction` 调用本函数业务端点**：Web SDK V4 的 GATEWAY 通道按 HTTP 状态码判成败，2xx（即使响应体含 `code`）会被判为成功，导致业务失败被误判。本函数仅通过网关 URL 直连访问。
- 回调与二进制内容走原始出口，不包成 JSON；二进制能力默认返回 `{ contentType, size }`，加 `?raw=1` 返回 base64 原始内容。
- 查询分页使用 `limit` 与 `offset`：`limit` 默认 20、上限 100，`offset` 默认 0。

## 四类流量

| 流量 | 路径 | 鉴权 | 响应 |
|---|---|---|---|
| 管理面 | `/wechat/admin/**` | `Authorization: Bearer <WECHAT_ADMIN_KEY>` | V4 四字段 JSON 包络 |
| 代理面 | `/wechat/api/{account}/**` | 同上 | V4 JSON；二进制能力返回原始内容 |
| 微信回调 | `/wechat/callback/{account}` | 微信 `signature` / `msg_signature` | 纯文本 `echostr` 或 XML |
| 设备会话代理 | `/wechat/proxy/**` | cloudbase 会话 Bearer | V4 四字段 JSON 包络 |

## 健康检查

`GET /wechat/health` 无需鉴权，返回 `serverTime`、`configReady`、`accountCount`。数据库不可用时 `accountCount` 为 `null`，不回显环境变量或账号标识。

## 管理面 API

下表路径均省略 `/wechat` 前缀。

| 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|
| GET | `/health` | 无 | 配置就绪与账号数量 |
| GET | `/admin/accounts` | 无 | 账号列表，返回掩码字段 |
| POST | `/admin/accounts` | JSON | 新增或整字段更新账号 |
| GET | `/admin/accounts/{account}` | 无 | 账号详情，返回掩码字段 |
| PATCH | `/admin/accounts/{account}` | JSON | 局部更新 `appName`、`remark`、`msgMode`、`status` |
| DELETE | `/admin/accounts/{account}` | 无 | 删除账号及其令牌 |
| POST | `/admin/accounts/{account}/verify` | 无 | 校验凭据并写入 `verifiedAt` |
| POST | `/admin/accounts/reencrypt` | 无 | 主密钥轮换后批量重加密 |
| GET | `/admin/tokens/{account}` | `kind` | 令牌元信息，不返回明文 |
| POST | `/admin/tokens/{account}/refresh` | JSON / `kind` | 强制刷新，返回刷新后的元信息 |
| GET | `/admin/replies` | `account` | 规则列表，可按账号过滤 |
| POST | `/admin/replies` | JSON | 新增关键字规则 |
| PATCH | `/admin/replies/{id}` | JSON | 更新 `priority` / `enabled` |
| DELETE | `/admin/replies/{id}` | `account` | 删除规则，`account` 为必填查询参数 |
| GET | `/admin/events` | `account`、`msgType`、`event`、`limit`、`offset` | 回调事件分页 |
| GET | `/admin/audit` | `account`、`limit`、`offset` | 调用审计分页 |

账号新增示例：

```bash
curl -X POST https://<env>.service.tcloudbase.com/wechat/admin/accounts \
  -H "Authorization: Bearer $WECHAT_ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"alias":"main","appid":"wx1234567890abcdef","appSecret":"…","token":"…","encodingAesKey":"…","msgMode":"safe","type":"service"}'
```

必填字段为 `alias`、`appid`、`appSecret`；可选字段为 `appName`、`type`、`token`、`encodingAesKey`、`msgMode`、`remark`、`status`。回调需配置 `token`、`encodingAesKey` 与 `msgMode`。响应只返回掩码字段（`appSecretMask`、`hasToken`、`hasAesKey`），不回显密钥明文。

`kind` 只接受 `access_token` 与 `jsapi_ticket`，缺省为 `access_token`。刷新示例：

```bash
curl -X POST https://<env>.service.tcloudbase.com/wechat/admin/tokens/main/refresh \
  -H "Authorization: Bearer $WECHAT_ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"kind":"jsapi_ticket"}'
```

关键字规则示例：

```json
{
  "account": "main",
  "matchType": "prefix",
  "keyword": "帮助",
  "replyType": "text",
  "payload": { "content": "输入「菜单」查看功能列表" },
  "priority": 10,
  "enabled": true
}
```

`matchType` 支持 `exact` / `prefix` / `contains`；`replyType` 支持 `text`、`image`、`voice`、`video`、`music`、`news`、`transfer_customer_service`。`PATCH` 仅允许修改 `priority` 与 `enabled`。

## 代理面 API

通用入口 `POST /wechat/api/{account}/call`：

```bash
curl -X POST https://<env>.service.tcloudbase.com/wechat/api/main/call \
  -H "Authorization: Bearer $WECHAT_ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"capability":"menu.get","params":{}}'
```

请求体字段：

| 字段 | 类型 | 说明 |
|---|---|---|
| `capability` | string | 必填，必须来自 `packages/wechat-mp/src/capabilities.ts` |
| `params` | object | 可选，按能力声明传入 query / JSON / multipart 参数 |
| `raw` | boolean | 可选；等价于查询参数 `?raw=1`，用于请求二进制返回 |

调用方不能传入 URL、`access_token` 或凭据类能力；令牌由服务端注入。multipart 能力不接受通用入口调用，需使用语义化素材端点。

语义化端点按能力表组织，具体参数由 `capabilities.ts` 决定：GET / DELETE 从查询串取参，POST / PATCH / PUT 从 JSON 请求体取参，路径段自动补入对应字段。

| 分组 | 端点 |
|---|---|
| 自定义菜单 | `/api/{account}/menu`、`/menu/conditional`、`/menu/match`、`/menu/current` |
| 基础消息 | `/api/{account}/messages/custom`、`/typing`、`/mass`、`/mass/preview`、`/mass/{msgId}`、`/template`、`/templates`、`/custom/records` |
| 素材管理 | `/api/{account}/media/temp`、`/media/permanent`、`/media/news`、`/media/count`、`/media/uploadimg` |
| 留言管理 | `/api/{account}/comments`、`/comments/open`、`/close`、`/mark`、`/unmark`、`/comments/reply` |
| 发布能力 | `/api/{account}/drafts`、`/drafts/{mediaId}`、`/drafts/count`、`/publish`、`/publish/{publishId}`、`/publish/articles/{articleId}` |
| 用户管理 | `/api/{account}/users`、`/users/{openid}`、`/users/batch`、`/users/{openid}/remark`、`/tags`、`/tags/{tagId}/users`、`/blacklist` |
| 数据统计 | `/api/{account}/datacube/users`、`/articles`、`/read`、`/share`、`/messages`、`/interfaces`（含 `hour` / `week` / `month` / `dist` 变体） |
| 其它 | `/api/{account}/qrcode`、`/qrcode/{ticket}`、`/shorturl`、`/ticket/jsapi`、`/callback-ip`、`/quota/clear`、`/autoreply`、`/token/refresh` |

素材上传使用 JSON + base64，原始字节上限 6 MiB：

```json
{
  "type": "image",
  "fileBase64": "…",
  "filename": "a.png",
  "contentType": "image/png",
  "field": "media"
}
```

可选 `description` 对象会序列化后作为附加表单字段传递。获取素材与二维码图片默认返回元信息，带 `?raw=1` 返回二进制。

## 设备会话代理 API

三条路由未限制 HTTP 方法，调用时统一使用 POST + JSON。Bearer 令牌由 cloudbase 函数签发与刷新，不是 `WECHAT_ADMIN_KEY`；会话档案与设备档案共用 `cb_sessions` / `cb_clients`。

| 路径 | 授权动作 | 请求体 | 说明 |
|---|---|---|---|
| `/wechat/proxy/accounts/credentials` | `cloudbase/wechat/credentials` | `alias`、`appid`、`appSecret` | 保存凭据并校验；`appSecret` 须为 16–64 位；只回掩码 |
| `/wechat/proxy/accounts/sync` | `cloudbase/wechat/accounts/sync` | `alias`、`displayName?`、`remark?`、`accountType?`、`status?`、`verified?` | 回写展示信息；`status` 仅接受 `active` / `disabled`，`verified` 传字符串 `"true"` 才视为真 |
| `/wechat/proxy/invoke` | `cloudbase/wechat/invoke` | `account`、`action`、`query?`、`body?` | 平台动作名映射为能力白名单后调用微信 API |

动作名只接受登记项，未知动作返回 `ACTION_UNKNOWN`；`file` 与二进制上传走语义化素材端点，不经设备代理通用调用。

## 微信回调 API

公众平台「服务器配置」：

- URL：`https://<env>.service.tcloudbase.com/wechat/callback/main`
- Token / EncodingAESKey：与账号记录一致
- 消息加解密方式：安全模式（推荐）/ 兼容 / 明文，与账号 `msgMode` 一致

GET 校验 `signature`、`timestamp`、`nonce`，通过后原样返回 `echostr`。POST 校验 `msg_signature` 并处理 XML 或密文。流程为：验签（5 分钟时间窗）→ 安全模式解密并校验 AppID → 按 `MsgId` 或事件摘要幂等落库 → 关键字规则匹配 → 被动回复（安全模式加密）→ 审计。重复推送与未命中规则均返回 `success`。

关键字规则支持 `exact` / `prefix` / `contains`，不支持正则；文本回复上限 2048 字节，图文 1–10 条。

## 存储集合

| 集合 | 主键 | 说明 |
|---|---|---|
| `wx_accounts` | 账号别名 | 账号档案与加密凭据 |
| `wx_tokens` | `{appid}_{kind}` | 令牌密文、到期时间、锁与失败计数 |
| `wx_replies` | `{alias}_reply_{随机}` | 关键字规则 |
| `wx_events` | `msg_{MsgId}` 或派生摘要 | 回调事件，30 天保留 |
| `wx_audit_logs` | `requestId` | 调用审计，30 天保留 |
| `wx_users` | `{appid}_{openid}` | 用户最近互动 |
| `wx_meta` | `wechat-platform` | 平台元数据 |

集合在首次访问时自动创建；`expireAt` 由入口完成钩子中每小时最多一次的清理任务按条件删除。

## 安全与限制

- 管理密钥常量时间比较，支持双槽轮换；来源白名单可选，配置后来源缺失即拒绝。
- 管理面 20 qps / 突发 40；回调面按来源 IP 10 qps / 突发 20，单用户 60 次/分钟。
- 能力路径只能来自白名单，接口域名只允许官方地址或本地回环。
- XML 解析拒绝 DOCTYPE 与实体声明，限制总长 64 KiB、节点 200、嵌套 5 层、单文本 16 KiB。
- 令牌刷新走数据库 CAS 锁；失效时最多强制刷新并重放一次；刷新失败优先降级旧凭据。
- 回调响应必须在 5 秒内返回，链路内不做素材下载与第三方调用。
- 群发、模板消息、评论等接口依赖公众号类型与认证状态，未开通返回 `48001`。

更多实现细节见 [`docs/wechat-gateway.md`](../../docs/wechat-gateway.md)。
