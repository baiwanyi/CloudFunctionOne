# 中间件安全设计（HTTP 层通用能力）

本文描述 `packages/runtime/src/middleware` 已落地的安全能力、职责边界与仍需业务侧保证的约束。状态以当前实现和测试为准：运行时只提供通用能力，不感知业务错误码、密钥与数据库状态。

## 1. 分层边界

| 层 | 安全职责 | 归属 |
|---|---|---|
| HTTP 中间件层 | 事件归一、头/路径/查询串净化、请求体计量与 JSON 形状限制、来源 IP 取值、请求方法校验、认证头语法解析、统一响应出口与安全响应头、守卫链、路由匹配 | `packages/runtime/src/middleware` |
| 安全原语层 | 摘要 / HMAC / 常量时间比较 / 随机标识 / 规范化 JSON、日志文本脱敏、实例滑动窗口计数、幂等 / 配额 / 熔断 / 限流等治理原语、副作用失败降级 | `packages/runtime/src/middleware/security` |
| 通用基础设施层 | 实例内 TTL 缓存（有效期判定、stale 兜底、主动失效、容量淘汰） | `packages/runtime/src/middleware/cache` |
| 业务鉴权层 | 签名协议与时间窗、会话校验、授权、失败锁定、nonce、配对 | `packages/device-auth/src` |
| 业务准入层 | 设备 QPS、配对准入、失败锁定、日配额、上游熔断与幂等状态 | 各云函数 `lib/`，状态存数据库；runtime 只提供可复用原语 |
| 部署/网关层 | 单入口暴露、数据库内网、安全组、集合权限、产物校验 | `cloudbaserc.json`、`README.md` 第六、七节 |

**硬约束**：中间件不得反向 import 云函数模块；不得读取 `process.env`；运行时只依赖 Node 内置模块。业务函数不得再各自实现摘要、常量时间比较、随机串、日志脱敏、窗口计数、TTL 缓存、副作用降级、Bearer 解析或方法校验——这些能力统一从 `packages/runtime/src/middleware` 复用。

## 2. 已落地的安全能力

| 能力 | 实现与行为 | 位置 |
|---|---|---|
| 安全响应头 | 默认 7 项：`Content-Type`、`X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy`、`Cache-Control`、`Content-Security-Policy`、`Strict-Transport-Security`。全部 JSON / 原始响应统一经 `renderResponse` / `renderRawResponse` 输出 | `http/response.ts` 的 `DEFAULT_SECURITY_HEADERS` |
| 安全头覆盖 | `securityHeaders` 可整套替换默认头；`extraHeaders` 按头名大小写不敏感去重，不得覆盖基线；非法头名或含控制字符的头值整条丢弃 | `app-factory.ts`、`http/response.ts` |
| CORS 白名单 | `corsOrigins` 精确匹配来源，默认空数组即关闭；`*` 与非 http/https 来源在构造期抛错；未命中不输出 CORS 头。OPTIONS 预检在守卫前短路返回 204，只回写合法 CORS 头 | `http/cors.ts`、`app-factory.ts` |
| 来源 IP | 只读 `requestContext` 的候选字段及一层 IP 语义字段，绝不读 `X-Forwarded-For` / `X-Real-IP`；IPv4 去前导零、IPv6 小写、IPv4-mapped 折叠，非法输入返回 `null` | `http/ip.ts` |
| JSON 形状限制 | 默认嵌套深度 ≤ 8、总键数 ≤ 200；解析前预扫、解析后递归校验；非法 JSON、非对象、循环引用与超限抛 `HttpInputError(400)` | `http/json.ts` |
| 原型污染防护 | 头键统一小写并丢弃 `__proto__` / `constructor` / `prototype`，结果使用无原型对象 | `http/request.ts` |
| 请求体积限制 | 请求体按 base64 解码后以 UTF-8 计量；默认上限 5.5 MiB，`maxBodyBytes` 可覆盖；超限抛 `HttpInputError(413)` | `http/request.ts`、`app-factory.ts` |
| 请求追踪 | `requestId` 默认 8 位十六进制，解析前生成；`digestBody` 钩子供业务注入摘要；平台 context 经 V4 `parseContext` 归一后进入 `ScopeSeed.context` | `app-factory.ts`、`shared/function-context.ts` |
| 路径归一 | `normalizePath` 去查询串并剥前缀，`stripPathPrefix` 仅识别 `${prefix}/`，避免把 `/cloudbasex` 误判为挂载路径 | `http/request.ts` |
| 响应兜底 | `JSON.stringify` 异常时返回 V4 四字段中文包络并尽量保留 `requestId`；自定义渲染出口抛错时同样回落到 V4 兜底 | `http/response.ts`、`app-factory.ts` |
| 完成钩子隔离 | `onCompleted` 的同步抛出与异步拒绝一律吞掉并降级到 console；`shouldAwaitCompletion` 控制是否等待钩子结束 | `app-factory.ts`、`security/fail-safe.ts` |
| 密码学原语 | `sha256Hex` / `hmacSha256Hex` / `randomHex` / `createToken` / `createRequestId` / `digestPrefix` / `canonicalJson` 只依赖 `node:crypto`；摘要比较统一使用 `isEqualDigest` | `security/crypto.ts` |
| 日志文本净化 | `sanitizeText` 剔除 ASCII/C1 控制字符与 `U+2028` / `U+2029`，按码点截断；用户可控文本入日志前统一处理 | `security/sanitize.ts` |
| 窗口计数 | `createWindowCounter` 提供窗口内计数、超窗重置与容量淘汰，供业务实现限流与失败计数 | `security/window-counter.ts` |
| 认证头解析 | `extractBearerToken` 只做 scheme 与令牌语法解析，缺失与畸形统一返回 `null`；`readUserAgent` 截断 UA，禁止参与鉴权 | `http/auth-headers.ts` |
| 方法白名单 | `assertMethodAllowed` 不匹配时抛 `HttpInputError(405)`，由业务映射为 `METHOD_NOT_ALLOWED` | `http/method.ts` |
| 状态缓存 | `createTtlCache` 统一有效期判定、stale 兜底、主动失效与容量淘汰；「记录不存在」也可作为命中值缓存 | `cache/ttl-cache.ts` |
| 副作用降级 | `runSideEffectSafely` 默认吞 Error、重抛非 Error；`runSideEffectDetached` 一律吞掉；完成钩子调用点使用 `swallowAll` | `security/fail-safe.ts` |
| 守卫与路由 | 执行顺序为「全局守卫 → 管道 → 路由匹配 → 路由级守卫 → handler」。管道在匹配前执行，未命中路由也会执行；路由级守卫只在命中后执行 | `core/define-function.ts`、`middleware-chain.ts` |
| 请求日志字段 | `CompletionInput` 提供 method / path；`RequestLogEntry` 固定写入 `requestId` / `status` / `ok` / `durationMs` / `errorCode` / `clientIp` / `clientId` / `action` / `method` / `path` / `bodyBytes` | `app-factory.ts`、`shared/request-log.ts` |

**HSTS 当前状态**：`Strict-Transport-Security: max-age=31536000; includeSubDomains` 已纳入 `DEFAULT_SECURITY_HEADERS`，所有使用默认头的入口都会输出；需要移除时由业务显式覆盖 `securityHeaders`。

## 3. 待补强

### 错误响应文本兜底

- **现状**：`normalizeError` 抛错时由入口工厂返回固定中文 V4 兜底包络；自定义渲染出口抛错时也有兜底。但 `normalizeError` 正常返回的 `code` / `message` 仍由业务构造，runtime 不做通用字符串清洗。
- **约束**：中间件不解析业务错误码表；不吞掉业务正常返回的中文提示；不回显请求体原文、令牌或环境变量取值。
- **验收**：业务错误映射异常或返回不可信文案时，响应仍是合法 JSON 且不含敏感信息。

## 4. 明确不下沉的安全能力

| 能力 | 归属 | 理由 |
|---|---|---|
| 签名协议、会话、配对码、refresh 重用检测 | `packages/device-auth/src` | 依赖 `clientSecret`、动作/账号授权与业务错误码；无协议语义的原语已下沉 |
| 授权与最小权限、密钥管理 | `packages/device-auth/src` 与各函数 `lib/config.ts` | 需要读取数据库客户端档案与主密钥，违反中间件零 env / 零 DB 约束 |
| 令牌桶 / 日配额、IP 两阶段与阶梯封禁、熔断 | 业务函数 `lib/` | 依赖集合状态与业务阈值，属于准入策略；runtime 只提供计数、缓存与熔断原语 |
| 来源准入黑白名单与开关 | 业务函数 `lib/accessControl.ts` + `routes/guards.ts` | 规则存 `cb_access_rules`，由 API Key 保护的管理端点编辑；网关 OPA 不提供 NoSQL 查询能力 |
| 数据脱敏、审计与隐私政策 | 业务函数与插件侧 | 涉及业务字段口径与 PIPL 合规声明 |
| 部署与运行安全、集合权限、安全组、产物校验 | 部署配置 | 非运行时代码 |

## 5. 维护约定

1. 新增中间件安全能力时，必须同步更新第 2 / 3 节，并在 [`../packages/runtime/src/middleware/README.md`](../packages/runtime/src/middleware/README.md) 登记选项或 API。
2. 任何下沉能力不得引入第三方运行时依赖；不得读取环境变量；不得反向 import 云函数代码。
3. 对应测试散布在 `__tests__/` 的单元与集成用例中，逐项列出通过 / 失败，不用汇总代替。
4. 门禁由根 `pnpm run typecheck` / `lint` / `test` / `audit` 承载，当前需本地人工执行；覆盖率阈值与合并方式见 [`README.md`](../README.md) 第九节。
5. 本节描述当前设计与边界；条款细节以对应实现与测试为准。
