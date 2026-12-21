# cloudbase 云函数

统一云函数：以单一函数承载设备鉴权、配对码签发、平台初始化、云开发信息与来源准入管理，各功能使用独立入口。

> 构建、部署、环境变量全集、集合与索引、测试与门禁等通用约定见 [根 README](../../README.md)（第三节配置、第六节部署、第七节集合与第九节门禁）。本文只描述本函数对外 API 与函数特有配置。

## API 总览

统一网关别名 `/cloudbase`（单条 WEB_SCF 路由，路径透传）。网关可能剥掉 `/cloudbase` 前缀，入口在路由前补回；设备端点挂在 `/cloudbase/device` 下。

| 能力 | 方法与路径 | 鉴权 |
|------|-----------|------|
| 设备配对 | `POST /cloudbase/device/auth.pair` | 配对码 |
| 换取会话 | `POST /cloudbase/device/auth.session` | 设备签名 |
| 刷新会话 | `POST /cloudbase/device/auth.refresh` | 设备签名 |
| 撤销当前会话 | `POST /cloudbase/device/auth.logout` | 会话 Bearer |
| 设备列表 | `GET /cloudbase/device/auth.devices` | 会话 Bearer |
| 吊销设备 | `DELETE /cloudbase/device/auth.devices/<clientId>` | 会话 Bearer |
| 云开发信息 | `GET /cloudbase/info` | 会话 Bearer + 管理凭据头 |
| 配对码签发 | `POST /cloudbase`，body `action=pairingCode.issue` | 服务端 API Key |
| 平台初始化 | `POST /cloudbase`，body `action=platform.init` | 服务端 API Key |
| 来源准入管理 | `POST /cloudbase`，body `action=accessRule.*` / `accessControl.config` | 服务端 API Key |

所有响应为 V4 四字段包络：成功带 `requestId` 与 `result`，失败带 `requestId` / `code` / `message`（详见「响应包络」）。

## 鉴权方式

| 通道 | 传递方式 | 适用端点 |
|------|----------|----------|
| 服务端 API Key | body 的 `credential` 字段，与 `CLOUDBASE_APIKEY` 常量时间比较 | 配对码签发、平台初始化、来源准入管理 |
| 设备签名 | 4 个 `x-wx-*` 请求头 | 换取会话、刷新会话 |
| 会话 Bearer | `Authorization: Bearer <sessionToken>` | 撤销会话、设备列表、吊销设备、云开发信息 |
| 管理 API 临时凭据 | `x-cloudbase-tc-secret-id` / `x-cloudbase-tc-secret-key` / `x-cloudbase-tc-token` 请求头 | 云开发信息（仅此端点，不接受 query） |

设备签名头：`x-wx-client-id`（配对得到的 clientId）、`x-wx-timestamp`（秒级 Unix 时间）、`x-wx-nonce`（随机串）、`x-wx-signature`。签名规范化串为四行拼接后以 `clientSecret` 做 HMAC-SHA256：

```text
clientId
timestamp
nonce
sha256(原始请求体)
```

签名覆盖**序列化后的原始请求体字符串**，验签前不得重新序列化。时间窗默认 300 秒。

## 设备鉴权端点

### 配对：POST /device/auth.pair

用一次性配对码换取设备凭据。`clientSecret` 只在此响应返回一次，需妥善保存用于后续签名。

请求体：`{ "pairingCode": "<配对码>", "deviceName": "<设备名>" }`（两者必填字符串）。

`result`：`{ "clientId", "clientSecret", "accountHints" }`。

### 换取会话：POST /device/auth.session

以设备签名换取会话。请求头带 4 个 `x-wx-*`，请求体可为空对象（签名须覆盖该原始字符串）。

`result`：`{ "sessionToken", "sessionExpiresIn", "refreshToken", "refreshExpiresIn" }`。

### 刷新会话：POST /device/auth.refresh

以设备签名 + `refreshToken` 静默续期，返回结构同换取会话。

请求体：`{ "refreshToken": "<非空字符串>" }`。

### 撤销会话：POST /device/auth.logout

以会话 Bearer 撤销当前会话。`result`：`{ "revoked": true }`。

### 设备列表：GET /device/auth.devices

以会话 Bearer 列出本设备组的设备。查询参数：`limit`（默认 20，最大 100）、`cursor`（正整数，下一页起始偏移）。

`result`：`{ "devices": [{ "clientId", "deviceName", "status", "lastSeenAt", "activeSessions" }], "cursor" }`；`cursor` 为 `null` 表示无下一页。

### 吊销设备：DELETE /device/auth.devices/<clientId>

以会话 Bearer 吊销本设备组内指定设备，目标须属于当前设备组。`result`：`{ "revokedClientId" }`。

## 云开发信息：GET /info

查询环境、套餐与资源点用量。需会话 Bearer，并附带宿主现取的 CLI 临时凭据头（三个 `x-cloudbase-tc-*` 头，至少提供 secretId 与 secretKey）；管理 API 临时凭据不接受 query 传入。查询参数 `force=1` 可跳过 15 分钟缓存强制刷新（但至少间隔 60 秒才打上游）。

`result` 为白名单 DTO，字段为：顶层 `isLive`（是否来自上游实时数据）、`fetchedAt`（抓取时间戳）、`env`（alias / maskedEnvId / status / region / packageId / packageName）、`billing`（packageFee / expireTime / isAutoRenew）、`credits`（periodStart / periodEnd / quota / packageUsed / packageResourceUsed / overage / historyUsed / remaining / isOverQuota / modules）。上游失败、熔断或凭据缺失时返回降级快照（`isLive=false`）。

## 管理端点（根路径 POST）

管理端点在 `/cloudbase` 根路径以 body 的 `action` 区分，服务端 API Key 放在 `credential`；HTTP 形态只接受 POST。

### 配对码签发

```bash
curl -X POST https://<envId>.service.tcloudbase.com/cloudbase \
  -H 'Content-Type: application/json' \
  -d '{"action":"pairingCode.issue","credential":"<服务端 API Key>","group":"home"}'
```

`group` 可选，仅允许字母、数字、下划线、连字符（1–32 位），非法或缺省回落 `home`。`result`：`{ "code", "expiresAt" }`（配对码只返回一次）。

### 平台初始化

新环境首次启用时调用，建齐全部集合并写入平台元数据，按 `expireAt` 回收过期治理文档；重复调用幂等。

```bash
curl -X POST https://<envId>.service.tcloudbase.com/cloudbase \
  -H 'Content-Type: application/json' \
  -d '{"action":"platform.init","credential":"<服务端 API Key>"}'
```

`result`：初始化概要（集合清单与元数据状态）。

### 来源准入管理

规则值须为规范化 IP 或 IPv4 CIDR（IPv6 仅精确地址），非法值拒绝。

| action | 字段 | result |
|---|---|---|
| `accessRule.set` | `value`（必填）、`priority`（非负整数，默认 0）、`enabled`（布尔，默认 true） | `{ "value" }` |
| `accessRule.remove` | `value`（必填） | `{ "value", "removed" }` |
| `accessControl.config` | `enabled`（布尔，默认 false）、`mode`（必填，`whitelist` / `blacklist`） | `{ "enabled", "mode" }` |
| `accessRule.list` | — | 配置与规则列表（含 `enabled` / `mode` / `rules`） |

白名单模式只放行命中规则的来源，黑名单模式只拒绝命中规则的来源；配置规则时须先加规则再启用，避免管理端点被自身策略锁死。规则与缓存口径见根 README 第七节「来源准入管理」。

## 响应包络

成功：`{ "requestId": "...", "result": <业务数据> }`。失败：`{ "requestId": "...", "code": "...", "message": "..." }`，HTTP 状态码与 `code` 共同表达失败。常见 `code`：`BAD_REQUEST`、`AUTH_INVALID`、`AUTH_FORBIDDEN`、`METHOD_NOT_ALLOWED`、`PAYLOAD_TOO_LARGE`、`NOT_FOUND`、`INTERNAL_ERROR`。响应只含白名单字段，不回显密钥、环境 ID、令牌、堆栈或客户端 IP 明文。

## 源码结构

| 目录 | 职责 |
|------|------|
| `index.ts` | 入口组装：`defineFunction` + 全局管道 + 路由表 + 错误归一 + 审计日志 |
| `middleware/` | runtime 中间件实现：`context` 作用域、`pipeline` 来源 IP 与计时、`guards` 路由级守卫 |
| `routes/` | 路由声明与处理器：`auth` 设备端点、`info` 云开发信息、`pairing` / `init` / `access-control` 管理端点 |
| `routes/handlers/` | 设备端点业务编排：配对、会话、设备管理，只读取守卫回填的鉴权结果 |
| `lib/` | 基础设施：配置、数据库句柄、设备鉴权装配、限流/配额/准入/熔断适配器、包络与文案 |

全局管道只执行 `resolveScopeClientIp`；耗时由作用域的单调时钟计算并写入请求日志（V4 包络不含 `meta` 字段）。路由级守卫按 `来源准入 → 方法白名单 → 鉴权` 声明，两者职责不交叉。所有响应经统一包络与 7 项安全响应头输出。

## 配置

环境变量全集见根 README 第三节。本函数特有口径：

- `CLOUDBASE_ENV_ID`：环境 ID，必填
- `CLOUDBASE_APIKEY`：服务端 API Key，数据库访问凭证
- `CLOUDBASE_MASTER_KEY`：主密钥，必填；`CLOUDBASE_MASTER_KEY_NEXT` 为轮换槽，可选
- `CLOUDBASE_REGION`：地域，构建期必填注入（见根 README 第三节）
- `CLOUDBASE_SIGNATURE_WINDOW`：签名时间窗，默认 300 秒；未登记到函数 `envKeys`，运行时取默认值
- `CLOUDBASE_CLIENT_IP_FIELD`：强制指定来源 IP 字段，可选。未配置时先按 `requestContext` 候选字段探测，再按值兜底识别。**2026-12-04 实测：本环境网关不下发来源 IP**——配对准入改为按「配对码 sha256 摘要」维度计数（单码 5 次/10 分钟且不写锁定表），诊断清单落到 `cb_meta/ip-diagnostic`；签名失败仍由设备维度的 `clientId` 锁定兜底

管理 API 临时凭据由宿主经请求头传入，不写入函数配置。

## 安全边界

- 设备级 QPS 与配对准入全部落库（`cb_rate_limits`）：本地令牌桶做零 IO 预检，跨实例固定窗口做硬上限；网关不下发来源 IP 时配对改为按配对码摘要计数且不写锁定表。会话令牌与刷新令牌只以摘要落库。
- 来源准入对高权限凭据端点同样生效：白名单模式下来源 IP 解析失败按 fail-closed 拒绝，黑名单模式仍 fail-open；配置规则时须先加规则再启用，避免管理端点被自身策略锁死。
- 签名失败锁定落库（`cb_lockouts`）且不依赖来源 IP：按 `clientId + IP` 双维度计数，IP 缺失时退化为按设备维度，不会跨设备共享；10 分钟窗口内 5 次失败即锁定 15 分钟，跨实例一致，存储读失败 fail-open。
- 设备级日配额按 UTC 日窗口在 `cb_quotas` 计数，用条件自增把「判限 + 扣减」收进一条语句，并发下不会超发。档位映射：`device.auth/devices` 与 `cloudbase/info` 归 `read`，`session` / `refresh` / `logout` / `device/revoke` 归 `write`，未登记动作按 `write` 计；`upload` / `publish` 为保留档位。
- 配额按调用次数计费（失败重试同样计入）。设备档案缺失 `dailyQuota` 时按标准额度补齐（read 5000 / write 300 / upload 100 / publish 5），显式写 0 才表示该档位禁止。
- 云开发信息上游由熔断器保护，状态落 `cb_circuits`：网络类错误连续 3 次失败熔断 30 秒，限频类熔断 60 秒，权限类与业务类不熔断；熔断打开期间直接返回 `isLive=false` 降级快照。
- 治理文档（`cb_nonces` / `cb_quotas` / `cb_rate_limits` / `cb_lockouts`）都带 `expireAt`，`platform.init` 时按条件删除回收，不依赖平台 TTL 索引。
- 配对码由服务端 API Key 保护（常量时间比较、经 HTTPS 传输），一次性使用且只以 sha256 摘要落库。
- 所有响应经统一包络与运行时的 7 项默认安全响应头输出，不回显密钥、环境 ID、请求头、堆栈或客户端 IP 明文。
- `Strict-Transport-Security` 直接沿用运行时默认基线（`max-age=31536000; includeSubDomains`），入口不再重复注入弱化值。
