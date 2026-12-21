# 微信公众号域包（`cloudfunctionone/wechat-mp`）

公众号协议与接口能力的源码包：能力白名单、HTTP 客户端、受限 XML、消息加解密、被动回复与关键字匹配。零第三方运行时依赖，只依赖 Node 内置 `node:crypto` 与全局 `fetch` / `FormData`。

包内不读取 `process.env`、不访问数据库、不引用任何云函数目录；账号凭据、存储与刷新编排由调用方注入。

## 接入方式

按汇总出口导入，不直接引用内部文件：

```ts
import {
    createWechatClient,
    decryptMessage,
    parseXml,
    matchReplyRule,
    WechatApiError,
} from '../../packages/wechat-mp/src'
```

## 模块

| 模块 | 职责 |
|---|---|
| `capabilities` | 能力白名单：能力名 → 接口路径、方法、请求体形态、是否需要 token |
| `client` | 按能力调用微信接口：持有配置、发起 fetch 并与协议层协作 |
| `errors` | `WechatApiError`、errcode 分类与中文文案 |
| `protocol/request` | 请求构造：能力声明与参数 → URL 查询串、JSON 或 multipart |
| `protocol/response` | 响应解析：HTTP 状态、errcode 归一与二进制分流 |
| `protocol/xml-parser` | 受限 XML 解析：拒绝危险声明与超限输入 |
| `protocol/xml-builder` | CDATA 片段生成：转义 `]]>` 防注入 |
| `protocol/signature` | SHA1 签名计算与常量时间比较 |
| `protocol/aes-crypt` | AES-128-CBC 解密与被动回复加密 |
| `protocol/reply` | 被动回复 XML 渲染（text / image / voice / video / music / news / 转人工客服） |
| `rules` | 关键字规则匹配：精确 → 最长前缀 → 最长包含 |
| `token` | 令牌过期判定、提前刷新窗口、并发锁与退避参数 |

## 能力白名单

能力表是代理面唯一的路径来源，调用方只传能力名与参数，URL 由客户端按本表拼接；新增接口只改 `src/capabilities.ts`。`body` 为请求体形态（none/query/json/multipart），`需 token` 决定是否注入 `access_token`，`raw` 表示响应为二进制，`凭据` 表示返回凭据类数据（代理面必须拒绝）。

| 能力名 | 方法 | 路径 | body | 需 token | 标记 | 说明 |
|---|---|---|---|---|---|---|
| `token.stable` | POST | `/cgi-bin/stable_token` | json | 否 | 凭据 | 获取稳定版接口调用凭据 |
| `token.normal` | GET | `/cgi-bin/token` | query | 否 | 凭据 | 获取普通接口调用凭据 |
| `menu.create` | POST | `/cgi-bin/menu/create` | json | 是 | — | 创建自定义菜单 |
| `menu.get` | GET | `/cgi-bin/menu/get` | none | 是 | — | 查询自定义菜单 |
| `menu.delete` | GET | `/cgi-bin/menu/delete` | none | 是 | — | 删除自定义菜单 |
| `menu.addConditional` | POST | `/cgi-bin/menu/addconditional` | json | 是 | — | 创建个性化菜单 |
| `menu.delConditional` | POST | `/cgi-bin/menu/delconditional` | json | 是 | — | 删除个性化菜单 |
| `menu.tryMatch` | POST | `/cgi-bin/menu/trymatch` | json | 是 | — | 测试个性化菜单匹配结果 |
| `menu.current` | GET | `/cgi-bin/get_current_selfmenu_info` | none | 是 | — | 查询自定义菜单配置 |
| `message.custom.send` | POST | `/cgi-bin/message/custom/send` | json | 是 | — | 发送客服消息 |
| `message.custom.typing` | POST | `/cgi-bin/message/custom/typing` | json | 是 | — | 发送客服输入状态 |
| `message.custom.records` | GET | `/customservice/getrecord` | query | 是 | — | 查询客服消息记录 |
| `message.mass.sendAll` | POST | `/cgi-bin/message/mass/sendall` | json | 是 | — | 按标签群发消息 |
| `message.mass.send` | POST | `/cgi-bin/message/mass/send` | json | 是 | — | 按 OpenID 列表群发消息 |
| `message.mass.preview` | POST | `/cgi-bin/message/mass/preview` | json | 是 | — | 预览群发消息 |
| `message.mass.get` | POST | `/cgi-bin/message/mass/get` | json | 是 | — | 查询群发消息状态 |
| `message.mass.delete` | POST | `/cgi-bin/message/mass/delete` | json | 是 | — | 删除群发消息 |
| `message.template.send` | POST | `/cgi-bin/message/template/send` | json | 是 | — | 发送模板消息 |
| `message.template.list` | GET | `/cgi-bin/message/template/get_all_private_template` | none | 是 | — | 获取私有模板列表 |
| `message.template.delete` | POST | `/cgi-bin/message/template/del_private_template` | json | 是 | — | 删除私有模板 |
| `message.template.subscribe` | POST | `/cgi-bin/message/template/subscribe` | json | 是 | — | 发送一次性订阅消息 |
| `message.mass.speed.get` | GET | `/cgi-bin/message/mass/speed/get` | none | 是 | — | 查询群发消息发送速度 |
| `message.mass.speed.set` | POST | `/cgi-bin/message/mass/speed/set` | json | 是 | — | 设置群发消息发送速度 |
| `media.uploadTemp` | POST | `/cgi-bin/media/upload` | multipart | 是 | — | 上传临时素材 |
| `media.getTemp` | GET | `/cgi-bin/media/get` | query | 是 | raw | 获取临时素材 |
| `media.getTempHd` | GET | `/cgi-bin/media/get/jssdk` | query | 是 | raw | 获取高清语音素材 |
| `media.uploadPermanent` | POST | `/cgi-bin/material/add_material` | multipart | 是 | — | 新增永久素材 |
| `media.addNews` | POST | `/cgi-bin/material/add_news` | json | 是 | — | 新增永久图文素材 |
| `media.updateNews` | POST | `/cgi-bin/material/update_news` | json | 是 | — | 修改永久图文素材 |
| `media.getPermanent` | POST | `/cgi-bin/material/get_material` | json | 是 | raw | 获取永久素材 |
| `media.batchGet` | POST | `/cgi-bin/material/batchget_material` | json | 是 | — | 批量获取永久素材 |
| `media.delete` | POST | `/cgi-bin/material/del_material` | json | 是 | — | 删除永久素材 |
| `media.count` | GET | `/cgi-bin/material/get_materialcount` | none | 是 | — | 获取素材总数 |
| `media.uploadImg` | POST | `/cgi-bin/media/uploadimg` | multipart | 是 | — | 上传图文消息内的图片 |
| `comment.open` | POST | `/cgi-bin/comment/open` | json | 是 | — | 打开文章评论 |
| `comment.close` | POST | `/cgi-bin/comment/close` | json | 是 | — | 关闭文章评论 |
| `comment.list` | POST | `/cgi-bin/comment/list` | json | 是 | — | 查看文章评论 |
| `comment.mark` | POST | `/cgi-bin/comment/markelect` | json | 是 | — | 标记评论为精选 |
| `comment.unmark` | POST | `/cgi-bin/comment/unmarkelect` | json | 是 | — | 取消评论精选 |
| `comment.delete` | POST | `/cgi-bin/comment/delete` | json | 是 | — | 删除评论 |
| `comment.reply.add` | POST | `/cgi-bin/comment/reply/add` | json | 是 | — | 回复评论 |
| `comment.reply.delete` | POST | `/cgi-bin/comment/reply/delete` | json | 是 | — | 删除回复 |
| `draft.add` | POST | `/cgi-bin/draft/add` | json | 是 | — | 新增草稿 |
| `draft.update` | POST | `/cgi-bin/draft/update` | json | 是 | — | 修改草稿 |
| `draft.get` | POST | `/cgi-bin/draft/get` | json | 是 | — | 获取草稿详情 |
| `draft.delete` | POST | `/cgi-bin/draft/delete` | json | 是 | — | 删除草稿 |
| `draft.batchGet` | POST | `/cgi-bin/draft/batchget` | json | 是 | — | 批量获取草稿 |
| `draft.count` | GET | `/cgi-bin/draft/count` | none | 是 | — | 获取草稿总数 |
| `publish.submit` | POST | `/cgi-bin/freepublish/submit` | json | 是 | — | 发布草稿 |
| `publish.get` | POST | `/cgi-bin/freepublish/get` | json | 是 | — | 查询发布状态 |
| `publish.delete` | POST | `/cgi-bin/freepublish/delete` | json | 是 | — | 删除已发布文章 |
| `publish.batchGet` | POST | `/cgi-bin/freepublish/batchget` | json | 是 | — | 批量获取已发布文章 |
| `publish.article` | GET | `/cgi-bin/freepublish/getarticle` | query | 是 | — | 获取已发布文章详情 |
| `user.list` | GET | `/cgi-bin/user/get` | query | 是 | — | 获取用户列表 |
| `user.info` | GET | `/cgi-bin/user/info` | query | 是 | — | 获取用户基本信息 |
| `user.infoBatch` | POST | `/cgi-bin/user/info/batchget` | json | 是 | — | 批量获取用户信息 |
| `user.remark` | POST | `/cgi-bin/user/info/updateremark` | json | 是 | — | 设置用户备注名 |
| `tag.list` | GET | `/cgi-bin/tags/get` | none | 是 | — | 获取标签列表 |
| `tag.create` | POST | `/cgi-bin/tags/create` | json | 是 | — | 创建标签 |
| `tag.update` | POST | `/cgi-bin/tags/update` | json | 是 | — | 编辑标签 |
| `tag.delete` | POST | `/cgi-bin/tags/delete` | json | 是 | — | 删除标签 |
| `tag.users` | POST | `/cgi-bin/user/tag/get` | json | 是 | — | 获取标签下用户 |
| `tag.batchTag` | POST | `/cgi-bin/tags/members/batchtagging` | json | 是 | — | 批量为用户打标签 |
| `tag.batchUnTag` | POST | `/cgi-bin/tags/members/batchuntagging` | json | 是 | — | 批量取消用户标签 |
| `tag.userTags` | POST | `/cgi-bin/tags/getidlist` | json | 是 | — | 获取用户标签列表 |
| `blacklist.list` | POST | `/cgi-bin/tags/members/getblacklist` | json | 是 | — | 获取黑名单列表 |
| `blacklist.add` | POST | `/cgi-bin/tags/members/batchblacklist` | json | 是 | — | 批量拉黑用户 |
| `blacklist.remove` | POST | `/cgi-bin/tags/members/batchunblacklist` | json | 是 | — | 批量取消拉黑 |
| `datacube.users.summary` | POST | `/datacube/getusersummary` | json | 是 | — | 用户增减数据 |
| `datacube.users.cumulate` | POST | `/datacube/getusercumulate` | json | 是 | — | 累计用户数据 |
| `datacube.articles.summary` | POST | `/datacube/getarticlesummary` | json | 是 | — | 图文群发每日数据 |
| `datacube.articles.total` | POST | `/datacube/getarticletotal` | json | 是 | — | 图文群发总数据 |
| `datacube.read` | POST | `/datacube/getuserread` | json | 是 | — | 图文统计数据 |
| `datacube.read.hour` | POST | `/datacube/getuserreadhour` | json | 是 | — | 图文统计分时数据 |
| `datacube.share` | POST | `/datacube/getusershare` | json | 是 | — | 图文分享数据 |
| `datacube.share.hour` | POST | `/datacube/getusersharehour` | json | 是 | — | 图文分享分时数据 |
| `datacube.upstream.msg` | POST | `/datacube/getupstreammsg` | json | 是 | — | 消息发送数据 |
| `datacube.upstream.msgHour` | POST | `/datacube/getupstreammsghour` | json | 是 | — | 消息发送分时数据 |
| `datacube.upstream.msgWeek` | POST | `/datacube/getupstreammsgweek` | json | 是 | — | 消息发送周数据 |
| `datacube.upstream.msgMonth` | POST | `/datacube/getupstreammsgmonth` | json | 是 | — | 消息发送月数据 |
| `datacube.upstream.dist` | POST | `/datacube/getupstreammsgdist` | json | 是 | — | 消息发送分布数据 |
| `datacube.upstream.distWeek` | POST | `/datacube/getupstreammsgdistweek` | json | 是 | — | 消息发送分布周数据 |
| `datacube.upstream.distMonth` | POST | `/datacube/getupstreammsgdistmonth` | json | 是 | — | 消息发送分布月数据 |
| `datacube.interfaces` | POST | `/datacube/getinterfacesummary` | json | 是 | — | 接口分析数据 |
| `datacube.interfaces.hour` | POST | `/datacube/getinterfacesummaryhour` | json | 是 | — | 接口分析分时数据 |
| `qrcode.create` | POST | `/cgi-bin/qrcode/create` | json | 是 | — | 创建二维码 |
| `qrcode.show` | GET | `/cgi-bin/showqrcode` | query | 否 | raw | 通过 ticket 换取二维码图片 |
| `shorturl.create` | POST | `/cgi-bin/shorturl` | json | 是 | — | 长链接转短链接 |
| `ticket.jsapi` | GET | `/cgi-bin/ticket/getticket` | query | 是 | 凭据 | 获取 jsapi_ticket |
| `system.callbackIp` | GET | `/cgi-bin/getcallbackip` | none | 是 | — | 获取微信服务器 IP 列表 |
| `quota.clear` | POST | `/cgi-bin/clear_quota` | json | 是 | — | 清空接口调用频次 |
| `autoreply.current` | GET | `/cgi-bin/get_current_autoreply_info` | none | 是 | — | 获取自动回复规则 |

能力查询 API：

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `listCapabilityNames()` | — | `readonly CapabilityName[]` | 列出全部能力名 |
| `getCapability(name: string)` | 能力名 | `CapabilitySpec \| null` | 按名取声明，未登记返回 `null`，绝不按调用方路径透传 |
| `isCapabilityName(name: string)` | 能力名 | `name is CapabilityName` | 类型守卫，供路由在调用前校验 |

## 客户端

```ts
const client = createWechatClient({ baseUrl: 'https://api.weixin.qq.com', timeoutMs: 15_000 })
const result = await client.call({
    capability: 'menu.get',
    accessToken,
})
```

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `createWechatClient(options: WechatClientOptions)` | 客户端配置 | `WechatClient` | 创建客户端，除 fetch 外不持有可变状态，可安全跨请求复用 |
| `client.call(options: WechatCallOptions)` | 能力名与参数 | `Promise<WechatCallResult>` | 按能力表发起一次调用 |

- `capability` 必须是 `CapabilityName` 联合中的键；未登记能力在调用前即被拒绝。
- `query` 能力的参数只接受字符串、数字与布尔值；对象与数组必须使用 `json` 能力。
- `multipart` 能力需提供 `upload`：`{ field, filename, contentType, data, extraFields? }`，`data` 为解码后的字节。
- 微信返回 `errcode !== 0` 时抛 `WechatApiError`，`errcode` 与分类可直接用于决定刷新令牌或熔断。
- 客户端不跟随重定向（`redirect: 'error'`），不接受调用方传入的 URL；新增接口只改 `capabilities.ts`。

## 协议

```ts
// 服务器配置验证
verifySignature(config, signature, timestamp, nonce)

// 安全模式：验签 → 解密 → 校验 appid
verifyMsgSignature(config, msgSignature, timestamp, nonce, encrypt)
const xml = decryptMessage(config, encrypt)

// 被动回复：加密得到 EncryptedReply，由调用方按微信协议组装响应 XML
const reply = encryptMessage(config, replyXml)
```

`config` 为 `{ token, encodingAesKey, appid }`；`encodingAesKey` 必须是 43 位标准 base64 字符。

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `computeSignature(token, timestamp, nonce)` | token、时间戳、nonce | `string` | 服务器配置验证的 SHA1 签名计算 |
| `computeMsgSignature(token, timestamp, nonce, encrypt)` | 同上 + 密文 | `string` | 安全模式消息签名计算 |
| `isSameSignature(expected, actual)` | 两个签名串 | `boolean` | 常量时间比较，禁止用 `===` |
| `verifySignature(config, signature, timestamp, nonce)` | 配置与签名头 | `boolean` | 服务器配置验证 |
| `verifyMsgSignature(config, msgSignature, timestamp, nonce, encrypt)` | 配置与安全模式签名头 | `boolean` | 安全模式消息验签 |
| `decryptMessage(config, encryptBase64)` | 配置与密文 | `string` | 解密安全模式消息，返回明文 XML 并校验尾部 appid |
| `encryptMessage(config, xml, timestamp?, nonce?)` | 配置、明文 XML、可选时间戳/nonce | `EncryptedReply` | 加密被动回复，返回 `{ encrypt, msgSignature, timestamp, nonce }`；不含组装响应 XML 的函数，需调用方按微信协议自行组装 |
| `buildReplyXml(message, reply, now?)` | 入站消息、回复载荷、可选秒级时间 | `string` | 生成明文被动回复 XML，收发双方对调 |
| `parseXml(raw, limits?)` | XML 文本、可选上限 | `Record<string, string>` | 受限解析，默认上限 `DEFAULT_XML_LIMITS` |
| `cdata(value)` | 文本 | `string` | 生成 CDATA 片段，转义 `]]>` 防注入 |
| `matchReplyRule(rules, content)` | 规则数组、消息内容 | `ReplyRule \| null` | 关键字匹配：精确 → 最长前缀 → 最长包含 |

## 令牌策略

| 导出 | 签名 | 用途 |
|---|---|---|
| `isTokenFresh(expiresAt, now)` | `(number, number) => boolean` | 判定令牌是否仍在提前刷新窗口之外 |
| `nextExpiresAt(expiresInSeconds, now)` | `(number, number) => number` | 按有效期换算到期时间戳 |
| `refreshBackoffMs(failCount)` | `(number) => number` | 失败次数对应的指数退避时长 |
| `TOKEN_SAFETY_MS` | `300_000` | 提前刷新安全窗口（5 分钟） |
| `TOKEN_LOCK_MS` | `15_000` | 刷新分布式锁时长（15 秒） |

## 错误

`WechatApiError` 是本域统一错误类型，`WechatApiError.is(error: unknown): error is WechatApiError` 为跨 realm 类型守卫（只校验形状，不依赖 `instanceof`）。

| 导出 | 签名 | 用途 |
|---|---|---|
| `fromErrcode(errcode)` | `(number) => WechatApiError` | 把微信 errcode 归一为错误实例：令牌失效 `WECHAT_TOKEN_INVALID`（可重试、归为 business）、配额 `WECHAT_RATE_LIMITED`（可重试、等待 60 秒、quota）、权限 `WECHAT_UNAUTHORIZED`（不可重试、permission）、其余 `WECHAT_API_ERROR`（不可重试、business） |
| `isTokenInvalidCode(errcode)` | `(number \| null) => boolean` | 判断是否令牌失效类 errcode（40001/40014/42001） |
| `messageOfErrcode(errcode)` | `(number) => string` | errcode 对应的中文文案，未知错误给通用文案，不回显上游原文 |
| `WechatFailureKind` | `'permission' \| 'quota' \| 'network' \| 'business' \| 'input'` | 失败分类，与运行时熔断分类口径一致 |

`WechatApiError` 公开字段：`code`、`errcode`（`number | null`）、`retryable`、`retryAfterSeconds`（`number | undefined`）、`kind`；构造入参 `WechatApiErrorInit` 另含可选 `cause`。`kind` 缺省为 `business`，`retryable` 缺省为 `false`。

## 约束

- XML 解析拒绝 `DOCTYPE` 与实体声明，限制总长 64 KiB、节点 200、嵌套 5 层、单文本 16 KiB。
- 关键字规则不支持正则，规避回溯型拒绝服务。
- 文本回复上限 2048 字节，图文回复 1–10 条，素材 ID / 标题 / 描述 / 链接均有字节上限，超出抛输入错误而非截断。
- 客户端不跟随重定向（`redirect: 'error'`），不接受调用方传入的 URL；新增接口只改 `capabilities.ts`。
- `multipart` 能力的 `type` 等标量参数按微信要求走 URL 查询串，文件体走 multipart 表单。
- 构造客户端时校验超时（100–60000 毫秒整数）与接口域名，非法配置直接抛错。

## 类型索引

| 类型 | 字段 |
|---|---|
| `CapabilityName` | `keyof typeof CAPABILITY_TABLE`，能力名联合 |
| `CapabilitySpec` | `method`、`path`、`body`、`requiresToken`、`raw?`、`credential?`、`description` |
| `WechatHttpMethod` | `'GET' \| 'POST'` |
| `WechatBodyKind` | `'none' \| 'json' \| 'query' \| 'multipart'` |
| `InboundMessage` | `toUser`、`fromUser`、`createTime`、`msgType`、`content`、`msgId`、`event`、`eventKey`、`raw` |
| `NewsArticle` | `title`、`description?`、`picUrl?`、`url` |
| `ReplySpec` | 判别联合：`text`/`image`/`voice`/`video`/`music`/`news`/`transfer_customer_service` |
| `ReplyMatchType` | `'exact' \| 'prefix' \| 'contains'` |
| `ReplyRule` | `id`、`account`、`matchType`、`keyword`、`reply`、`priority`、`enabled` |
| `MsgCryptConfig` | `token`、`encodingAesKey`、`appid` |
| `EncryptedReply` | `encrypt`、`msgSignature`、`timestamp`、`nonce` |
| `WechatUploadPart` | `field`、`filename`、`contentType`、`data`、`extraFields?` |
| `WechatCallOptions` | `capability`、`accessToken?`、`params?`、`upload?` |
| `WechatCallResult` | `payload`、`raw`、`contentType` |
| `WechatClient` | `call(options)` |
| `WechatClientOptions` | `baseUrl`、`timeoutMs`、`fetchImpl?` |
| `WechatFetch` | `(input, init?) => Promise<Response>` |
| `WechatApiErrorInit` | `code`、`message`、`errcode?`、`retryable?`、`retryAfterSeconds?`、`kind?`、`cause?` |
| `WechatFailureKind` | `'permission' \| 'quota' \| 'network' \| 'business' \| 'input'` |
| `XmlLimits` | `maxLength`、`maxDepth`、`maxNodes`、`maxTextLength` |
