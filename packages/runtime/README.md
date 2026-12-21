# 云函数运行时包（@cbf/runtime）

提供 HTTP 事件归一、统一响应出口、守卫与管道编排、安全原语、实例缓存与分布式治理能力的源码包。除 Node 内置模块外，运行时还依赖第三方 `@cloudbase/js-sdk`（仅用于平台上下文解析）；构建时由 esbuild 内联进各云函数，部署包形态不变。

## 接入方式

按相对路径从汇总出口导入，不直接引用内部文件：

```ts
import { createHttpFunction, parseJsonObject } from '../../packages/runtime/src/middleware'
import { defineFunction } from '../../packages/runtime/src/core'
import { okResponse } from '../../packages/runtime/src/shared/envelope'
```

`shared/` 目录无汇总出口，需按文件导入。`http/server.ts` 不属于汇总出口，直连服务时单独导入。

运行时依赖 Node 内置 `node:crypto`、`node:http`、`node:net` 与 `Buffer`，并依赖第三方 `@cloudbase/js-sdk`（根 `package.json` 声明为 `4.1.0-beta.3`）：`shared/function-context.ts` 的 `parseFunctionContext` 用它归一平台 context，入口工厂 `createHttpFunction` 在每次请求构造 `ScopeSeed.context` 时调用。全部配置由调用方注入，本包不读取 `process.env`，模块顶层无副作用。

---

## 一、入口与编排

### `createHttpFunction<TScope extends RequestScopeBase, TPayload>(options)`

创建符合「事件进、响应出」约定的云函数入口。固化编排为：生成 requestId → 创建作用域 → 事件归一 → OPTIONS 短路 → 守卫链 → 分发 → 异常归一 → 完成钩子 → 响应渲染。

| 参数 | 类型 | 必需 | 说明 |
|------|------|------|------|
| `createScope` | `(seed: ScopeSeed, runtimeContext?: unknown) => TScope` | 是 | 业务作用域工厂，接收 `{ requestId, startedAt, context? }`（`context` 为经 `parseFunctionContext` 归一的平台上下文）与云函数入口第二个参数（平台 context，Web 直连时为 `undefined`）；`clientIp` / `bodyBytes` / `bodyDigest` 由工厂回填；可用 `runtimeContext` 读取小程序身份等调用上下文 |
| `dispatch` | `(request, scope) => Promise<DispatchResult<TPayload>>` | 是 | 业务分发入口，返回状态码与业务载荷 |
| `normalizeError` | `(error, scope) => DispatchResult<TPayload>` | 是 | 异常归一，必须返回而不得再抛；解析、守卫、分发异常均经此映射 |
| `guards` | `readonly HttpGuard<TScope>[]` | 否 | 前置守卫，按声明顺序串行执行，抛错即中断；默认空 |
| `pathPrefix` | `string` | 否 | 挂载前缀，仅识别 `${prefix}/` 形式；默认不剥 |
| `securityHeaders` | `Readonly<Record<string, string>>` | 否 | 整套安全响应头覆盖；默认 `DEFAULT_SECURITY_HEADERS` |
| `corsOrigins` | `readonly string[] \| (() => readonly string[])` | 否 | 精确来源白名单，禁止 `*`；数组形态含非法值在构造期抛错。默认空数组即关闭 CORS |
| `createRequestId` | `() => string` | 否 | 请求 ID 生成器；默认 8 位十六进制 CSPRNG |
| `digestBody` | `(rawBody: string) => string` | 否 | 请求体摘要算法；默认不计算 |
| `maxBodyBytes` | `number` | 否 | 请求体字节上限，超限抛 413；默认 5.5 MiB |
| `resolveClientIp` | `(event: unknown) => string \| null` | 否 | 来源 IP 解析；默认探测 `requestContext` 网关字段 |
| `resolveResponseHeaders` | `(result, scope) => Readonly<Record<string, string>> \| undefined` | 否 | 按分发结果附加响应头（如 `Retry-After`） |
| `render` | `(input: RenderInput<TScope, TPayload>) => HttpResponse` | 否 | 响应渲染出口；缺省 JSON 包络，需要返回 XML/纯文本/二进制时注入 |
| `onCompleted` | `(input: CompletionInput) => void \| Promise<void>` | 否 | 完成钩子，入参含 `scope` / `result` / `method` / `path`；异常被吞掉 |
| `shouldAwaitCompletion` | `boolean` | 否 | 是否等待完成钩子结束；审计类函数应开启，默认不等待 |

**返回值**：`(event: unknown, runtimeContext?: unknown) => Promise<HttpResponse>`（第二个参数原样透传给 `createScope`，不写入日志）

**用途**：作为云函数 `main` 导出。OPTIONS 预检在守卫前短路返回 204，只回写 CORS 头。

### `createBaseScope(seed)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `seed` | `ScopeSeed` | 请求级元信息 `{ requestId, startedAt, context? }`；`context` 为归一后的平台上下文 |

**返回值**：`RequestScopeBase`（`requestId` / `startedAt` 取自 seed，`clientIp: null`、`bodyBytes: 0`、`bodyDigest: ''`）。**用途**：构造满足 `RequestScopeBase` 的基础作用域，供 `createScope` 复用或构造失败时兜底；经 `middleware` 汇总出口导出，被健康检查、云函数入口直接 import。

### `defineFunction<TScope extends RequestScopeBase, TPayload>(options)`

声明式入口：在 `createHttpFunction` 基础上增加路由表与中间件管道。

| 参数 | 类型 | 必需 | 说明 |
|------|------|------|------|
| `routes` | `readonly RouteDefinition[]` | 是 | 路由声明，每条含 `method` / `path` / `handler` / 可选 `guards` |
| `middlewares` | `readonly PipelineMiddleware[]` | 否 | 洋葱模型中间件管道，按声明顺序环绕执行 |
| `onMiss` | `(ctx, miss) => DispatchResult \| Promise<DispatchResult>` | 是 | 路由未命中处理，404/405 文案与错误码由业务声明 |
| 其余选项 | — | — | 透传 `HttpFunctionOptions` 中除 `dispatch` 外的全部字段 |

**返回值**：`(event: unknown, runtimeContext?: unknown) => Promise<HttpResponse>`（第二个参数原样透传给 `createScope`）

**执行顺序**：全局守卫 → 管道 → 路由匹配 → 路由级守卫 → handler。管道在匹配前执行，未命中路由也会执行；路由参数仅对 handler 与路由级守卫可见。

### `runGuards<TScope>(guards, request, scope)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `guards` | `readonly HttpGuard<TScope>[]` | 守卫数组 |
| `request` | `CloudFunctionRequest` | 归一化请求 |
| `scope` | `TScope` | 业务作用域 |

**返回值**：`Promise<void>`。**用途**：串行执行守卫，任一抛错即中断。

### `runPipeline<TScope>(middlewares, ctx)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `middlewares` | `readonly PipelineMiddleware<TScope>[]` | 中间件数组 |
| `ctx` | `PipelineContext<TScope>` | 含 `request` 与 `scope` 的上下文 |

**返回值**：`Promise<void>`。**用途**：以 `next()` 组成洋葱模型。`next()` 重复调用或未调用均抛错，管道不吞异常。

### 定时事件与任务调度（`core`）

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `isTimerEvent(event)` | `unknown` | `boolean` | 判断是否为平台 `Type='Timer'` 事件 |
| `normalizeTimerEvent(event)` | `unknown` | `TimerEvent`（`triggerName/scheduledAt/scheduledTime/message`） | 归一 Timer 事件；非 Timer、`TriggerName` 缺失、`Time` 缺失/无时区/无法解析抛 `TimerEventError`；`Message` 缺失或非法时返回空串，不抛 |
| `TimerEventError`（错误类） | `constructor(message: string)` | `Error` 子类（`name` 固定为 `TimerEventError`） | 供调用方区分事件格式错误与任务执行失败；由 `normalizeTimerEvent` 抛出 |
| `createScheduler({ tasks, lockStore, now? })` | `SchedulerOptions` | `Scheduler`（`handleTimer(event)`） | 按任务声明依次执行并返回 `SchedulerSummary` |
| `task.shouldRun(scheduledAt)` | `number` | `boolean` | 可选时间窗口判定；不命中记 `skipped(notDue)`，不占锁不执行 |
| `task.intervalMs` | 正数毫秒 | — | 派生时间片 `slot = floor(scheduledAt / intervalMs) * intervalMs` |
| `task.run(ctx)` | `TaskContext` | `void \| Promise<void>` | 任务主体；抛错隔离为 `failed`，错误消息脱敏截断 |
| `TaskLockStore` | `tryAcquire(id, owner, expiresAt)` / `release(id, owner)` | `Promise<boolean>` | 时间片认领存储；PG 侧用 `createPgTaskLockStore(kv, namespace)` |

同一任务同一时间片只能成功执行一次：认领键为 `任务名_时间片起点`，成功后记录保留至时间片结束（`expiresAt = max(slot + intervalMs, now + intervalMs)`），重复触发记 `skipped(locked)`；执行失败时条件释放认领以允许同片重试。任务名只允许字母、数字、下划线与连字符，重复声明在构造期抛错。单个任务失败（含认领存储异常，错误码 `LOCK_FAILED`；任务主体抛错且错误对象无字符串 `code` 时兜底错误码 `TASK_FAILED`，两者消息均经脱敏截断）不影响后续任务；摘要 `ok` 为全部任务均未失败。任务本身仍需幂等——执行跨越时间片边界时可能被下一时间片的实例再次进入。

```ts
import { createScheduler, normalizeTimerEvent } from '../../packages/runtime/src/core'
```

---

## 二、请求处理

### `buildCloudFunctionRequest(event, options)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `event` | `unknown` | 平台原始事件 |
| `options` | `RequestBuildOptions` | 含 `pathPrefix` / `requestId` / `startedAt` / `digestBody` / `resolveClientIp` / `maxBodyBytes` |

**返回值**：`CloudFunctionRequest`。**用途**：归一为头键小写、路径剥前缀、请求体已解码计量的请求快照。

### `readRawBody(event, maxBodyBytes?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `event` | `HttpEvent` | 平台事件 |
| `maxBodyBytes` | `number \| undefined` | 可选体积上限 |

**返回值**：`{ rawBody: string; bodyBytes: number }`。**用途**：按 `isBase64Encoded` 解码请求体并按 UTF-8 计量字节数。仅当 `isBase64Encoded=true` 时按 base64 编码长度粗判，超限抛 `HttpInputError(413)`，且非法 base64 抛 `HttpInputError(400)`；非 base64 请求体本函数不校验体积，其 `maxBodyBytes` 上限由 `buildCloudFunctionRequest` 在解码后按实际字节数判定。

### `normalizeHeaders(headers)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `headers` | `Record<string, string \| undefined> \| undefined` | 原始请求头记录 |

**返回值**：`Record<string, string>`。**用途**：仅保留字符串值；头键转小写并过滤 `__proto__` / `constructor` / `prototype`，结果无原型。

### `normalizeQuery(queryString)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `queryString` | `Record<string, string \| undefined> \| undefined` | 原始查询串记录 |

**返回值**：`Record<string, string>`。**用途**：仅保留字符串值，键保持平台原始大小写，不转小写也不过滤危险键，结果无原型。

### `normalizePath(rawPath, prefix?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `rawPath` | `string` | 原始路径 |
| `prefix` | `string` | 挂载前缀，仅识别 `${prefix}/` 形式；默认 `''` |

**返回值**：`string`。**用途**：去查询串并按需剥前缀；结果为空时归一为 `/`。

### `stripPathPrefix(path, prefix)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `path` | `string` | 待剥前缀的路径 |
| `prefix` | `string` | 挂载前缀，仅识别 `${prefix}/` 形式 |

**返回值**：`string`。**用途**：`prefix` 为空或路径不以 `${prefix}/` 开头时原样返回；命中时剥去前缀，剥后为空仍归一为 `/`。本函数不保证空路径归一（该保证由 `normalizePath` 提供）。

### `parseJsonObject(rawBody, limits?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `rawBody` | `string` | JSON 请求体文本 |
| `limits` | `JsonShapeLimits` | 可选 `{ maxDepth?, maxKeys? }`，默认 `DEFAULT_MAX_JSON_DEPTH`（8）层 / `DEFAULT_MAX_JSON_KEYS`（200）键 |

**返回值**：`Record<string, unknown>`。**用途**：解析前预扫形状、解析后递归校验；空体返回 `{}`；非法 JSON、非对象、超深或超宽抛 `HttpInputError(400)`。

### `inspectJsonShape(value, depth, counter, limits?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `value` | `unknown` | 待检查值 |
| `depth` | `number` | 起始深度 |
| `counter` | `{ keys: number }` | 累计键计数器 |
| `limits` | `JsonShapeLimits` | 形状上限 |

**返回值**：`string \| null`（错误描述或合法）。**用途**：递归校验深度、键总数与循环引用。

### `parseLimitParam(raw, fallback, max, label?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `raw` | `string \| undefined` | 查询参数原值 |
| `fallback` | `number` | 缺省值，必须为正整数且 ≤ max |
| `max` | `number` | 上限，必须为正整数 |
| `label` | `string` | 错误文案标签，默认 `limit` |

**返回值**：`number`。**用途**：解析分页 limit，超上限截断，非法值抛 400。

### `parsePositiveIntParam(raw, label)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `raw` | `string \| undefined` | 查询参数原值 |
| `label` | `string` | 错误文案标签 |

**返回值**：`number \| null`。**用途**：解析正整数游标；缺省或空串返回 `null`，非法值抛 400。

### `extractBearerToken(authorization)` / `readUserAgent(headers, maxLength?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `authorization` | `string \| undefined` | Authorization 头 |
| `headers` | `Record<string, string>` | 请求头 |
| `maxLength` | `number` | UA 截断长度，默认 120 |

**返回值**：`string \| null` / `string`。**用途**：仅做语法解析，不判断有效性；令牌超 512 字符返回 `null`，UA 按上限截断。

### `resolveClientIp(event, fieldOverride?)` / `normalizeIp(raw)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `event` | `unknown` | 平台事件 |
| `fieldOverride` | `string \| null` | 指定网关字段名，不做候选探测 |
| `raw` | `string` | 待规范化的 IP 文本 |

**返回值**：`string \| null`。**用途**：只读 `requestContext` 的网关注入字段 `sourceIp` / `sourceIP` / `clientIp` / `remoteAddress` / `remoteAddr`，绝不采信客户端可写的转发头；IPv4 去前导零、IPv6 小写、IPv4-mapped 折叠为 IPv4。

### `assertMethodAllowed(method, allowed, message?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `method` | `string` | 请求方法 |
| `allowed` | `readonly string[]` | 允许方法集合 |
| `message` | `string` | 自定义错误文案 |

**返回值**：`void`。**用途**：方法不匹配抛 `HttpInputError(405)`。

### `isRecord(value)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `value` | `unknown` | 待收窄值 |

**返回值**：`value is Record<string, unknown>`。**用途**：排除 `null` 与数组的对象收窄，不保证是纯 JSON 对象。

### `HttpInputError`

| 成员 | 类型 | 说明 |
|------|------|------|
| `constructor` | `(message: string, status = 400)` | 请求输入非法；可传 413 等状态 |
| `status` | `number` | HTTP 状态码 |

---

## 三、响应与 CORS

### `renderResponse(status, payload, extraHeaders?, baseHeaders?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `status` | `number` | HTTP 状态码；204 不输出 body |
| `payload` | `unknown` | 业务载荷，统一 JSON 序列化 |
| `extraHeaders` | `Readonly<Record<string, string>>` | 附加头，按头名大小写不敏感去重，不得覆盖安全基线 |
| `baseHeaders` | `Readonly<Record<string, string>>` | 整套安全头覆盖；默认 `DEFAULT_SECURITY_HEADERS` |

**返回值**：`HttpResponse`（`statusCode` / `headers` / `body` / `isBase64Encoded`）。**用途**：唯一 JSON 序列化出口；序列化失败返回 V4 四字段中文兜底包络。

### `renderRawResponse(status, body, contentType, extraHeaders?, baseHeaders?, isBase64Encoded?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `status` | `number` | HTTP 状态码 |
| `body` | `string` | 已构造好的响应体；二进制内容以 base64 给出 |
| `contentType` | `string` | 显式声明的 Content-Type；非法或空值回落为 `application/octet-stream` |
| `extraHeaders` | `Readonly<Record<string, string>>` | 附加头，按头名大小写不敏感去重，不得覆盖安全基线 |
| `baseHeaders` | `Readonly<Record<string, string>>` | 整套安全头覆盖；默认 `DEFAULT_SECURITY_HEADERS` |
| `isBase64Encoded` | `boolean` | 响应体是否为 base64，默认 `false` |

**返回值**：`HttpResponse`。**用途**：不经 JSON 序列化的原始内容出口，仅允许覆盖 Content-Type，其余安全头沿用基线。

### `DEFAULT_SECURITY_HEADERS`

| 头名 | 值 | 用途 |
|------|-----|------|
| `Content-Type` | `application/json; charset=utf-8` | JSON 响应 |
| `X-Content-Type-Options` | `nosniff` | 禁止 MIME 嗅探 |
| `X-Frame-Options` | `DENY` | 禁止嵌套 |
| `Referrer-Policy` | `no-referrer` | 不回传来源 |
| `Cache-Control` | `no-store` | 禁止缓存 |
| `Content-Security-Policy` | `default-src 'none'` | 禁止全部资源加载 |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` | 强制 HTTPS |

### `assertCorsOrigins(origins)` / `resolveCorsHeaders(origin, allowedOrigins)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `origins` / `allowedOrigins` | `readonly string[]` | 精确来源白名单 |
| `origin` | `string \| undefined` | 请求 Origin 头 |

**返回值**：`void` / `Readonly<Record<string, string>>`。**用途**：白名单含 `*` 或非 http(s) 绝对来源时抛错（校验）或返回空头（解析）；命中时返回 `Access-Control-Allow-Origin`、`Vary: Origin` 与暴露的 `Retry-After`。

### `resolvePreflightHeaders(origin, allowedOrigins, requestMethod, requestHeaders)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `origin` | `string \| undefined` | 请求 Origin 头 |
| `allowedOrigins` | `readonly string[]` | 精确来源白名单 |
| `requestMethod` | `string \| undefined` | `Access-Control-Request-Method` |
| `requestHeaders` | `string \| undefined` | `Access-Control-Request-Headers` |

**返回值**：`Readonly<Record<string, string>>`。**用途**：来源命中白名单才回写 `Allow-*` 头，并固定回写 `Access-Control-Max-Age: 600`（常量 `PREFLIGHT_MAX_AGE_SECONDS = 600`）；方法与头列表经 token 校验，非法时整项丢弃。

---

## 四、路由

### `createRouteTable<TValue>()`

**返回值**：`RouteTable<TValue>`，提供：

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `register` | `(method: string, pattern: string, value: TValue)` | `void` | 注册路由；方法名大小写不敏感，支持 `:param` 单段动态参数与末尾 `*rest` 通配段；同方法同路径或同形态不同参数名重复注册抛错 |
| `lookup` | `(method: string, path: string)` | `RouteLookup<TValue>` | 查找命中 `{ hit: { value, params } }` 或未命中 `{ miss: { status: 404 \| 405, allowed } }` |

**用途**：静态路径 Map 精确匹配优先，动态段正则预编译；参数统一解码，控制字符与 `..` 跳转段抛 400。

**通配方法**：模块内常量 `WILDCARD_METHOD = '*'`（非汇总出口）。以 `*` 注册的路由不参与方法判定——`lookup` 先按请求方法取精确值，未命中再取该通配值；计算 405 的 `allowed` 列表时会剔除 `*`。因此通配路由由 handler 自行校验方法，以便按端点定制 405 文案。

---

## 五、安全原语

### 密码学工具（`security/crypto`）

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `sha256Hex` | `(input: string \| Uint8Array)` | `string` | SHA-256 十六进制摘要；验签须传收到的原始字节 |
| `hmacSha256Hex` | `(secret: string \| Uint8Array, canonical: string)` | `string` | HMAC-SHA256 十六进制摘要 |
| `isEqualDigest` | `(left: string, right: string)` | `boolean` | 先比长度再常量时间比较；禁止用 `===` 比较摘要 |
| `randomHex` | `(byteLength: number)` | `string` | CSPRNG 随机十六进制串，长度为字节数两倍 |
| `createToken` | `()` | `string` | 32 字节随机凭据（clientSecret / sessionToken 等） |
| `createRequestId` | `()` | `string` | 8 位请求标识 |
| `digestPrefix` | `(digest: string)` | `string` | 摘要前 8 位，用于日志定位 |
| `canonicalJson` | `(value: unknown)` | `string` | 对象键字典序排列、无多余空白的规范化串；数组保持原序 |

### `sanitizeText(value, maxLength?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `value` | `string` | 待脱敏文本 |
| `maxLength` | `number` | 截断长度，默认 200；非法值按默认值处理 |

**返回值**：`string`。**用途**：剔除 ASCII/C1 控制字符与 `U+2028` / `U+2029`，按码点截断；用户可控内容入日志前调用。不得用于请求体原文。

### `runSideEffectSafely(label, task, swallowAll?)` / `runSideEffectDetached(label, task)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `label` | `string` | 失败日志标签 |
| `task` | `() => void \| Promise<void>` | 可跳过副作用 |
| `swallowAll` | `boolean` | 等待版是否吞掉全部异常；默认仅吞 Error，非 Error 重抛 |

**返回值**：`Promise<void>` / `void`。**用途**：失败只降级到 console，不影响主流程；输出经脱敏截断，不含请求体、令牌或环境变量。

---

## 六、实例级缓存与限流

以下能力状态仅在实例内存，多实例时全局上限约为「实例数 × 单实例阈值」。需严格全局一致时使用第七节分布式治理能力。

### `createTtlCache<T>(ttlMs, options?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `ttlMs` | `number` | 有效期毫秒数；非正数按 0 处理（写入即过期） |
| `options.maxEntries` | `number` | 键容量上限，默认 10000 |

**返回值**：`TtlCache<T>`，提供：

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `read` | `(key: string)` | `CacheRead<T>` | 命中判定只看有效性，`null` 也算命中；`stale` 保留最后值供降级 |
| `getOrLoad` | `(key, loader: () => Promise<T>)` | `Promise<T>` | 读取或回源，同键并发回源合并为一次 |
| `set` | `(key, value: T)` | `void` | 写入并刷新有效期 |
| `expire` | `(key: string)` | `void` | 主动过期但保留值 |
| `expireAll` | `()` | `void` | 全部键过期但保留值 |
| `invalidate` | `(key: string)` | `void` | 删除键，下次读取必须回源 |
| `clear` | `()` | `void` | 清空全部键（仅供测试） |

`CacheRead<T>` 为判别联合：`hit: true` 时 `fresh: T`；`hit: false` 时 `fresh: null`，两种情形 `stale` 均为 `T | null`。

### `createRateLimiter(options)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `options.maxEntries` | `number` | 桶容量上限，默认 10000 |
| `options.limited` | `(retryAfterSeconds: number) => Error` | 超限错误构造器，由业务绑定错误码与文案 |

**返回值**：`RateLimiter`，提供 `take(key, qps, burst): void`（消费一枚令牌，不足抛注入错误）与 `reset(): void`。`qps` 非正数（`qps <= 0`）或 `burst < 1`（含 `(0, 1)` 区间小数）时首次调用即拒绝；时钟回拨时不补充令牌。

### `createWindowCounter(options?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `options.maxEntries` | `number` | 键容量上限，默认 10000 |

**返回值**：`WindowCounter`，提供 `bump(key, windowMs): number`（打点并返回窗口内累计次数）、`reset(key): void`、`clear(): void`。窗口长度变化视为重置；命中键刷新 LRU 顺序。

### `createLockoutTable(options?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `options.maxEntries` | `number` | 键容量上限，默认 10000 |

**返回值**：`LockoutTable`，提供 `lockedUntil(key): number \| null`（未锁定返回 `null`）、`lock(key, lockedUntil): void`、`clear(): void`。已过期锁在容量打满时优先清理。

---

## 七、分布式治理

以下能力状态全部经注入的存储适配器读写，跨实例共享。

### `createIdempotencyManager(options)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `store` | `IdempotencyStore` | 存储适配器，接口定义于 `cloudsdkone/contracts`（含 `get` / `insert` / `set` / `replaceWhere`，字段见第十节）；本包实际调用 `insert` / `get` / `replaceWhere`，`set` 未被使用 |
| `recordId` | `(clientId, action, key) => string` | 主键派生 |
| `stuckMs` | `number` | pending 超时阈值，超过后允许 CAS 接管 |
| `expiry` | `(now: number) => number` | 记录过期时间字段值 |
| `missingKey` | `() => Error` | 非幂等动作缺少键时的错误 |
| `conflict` | `(retryAfterSeconds: number) => Error` | 并发冲突错误 |
| `onStuck` | `(id: string) => void` | pending 超时告警回调 |
| `replayFields` | `(action: string) => readonly string[]` | 成功后允许回放的字段白名单 |

**返回值**：`IdempotencyManager`，提供：

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `claim` | `(clientId, action, key, requestId)` | `Promise<ClaimOutcome>` | `claim` / `replay` / `conflict` 三态占位；未登记键一律拒绝 |
| `complete` | `(recordId, requestId, action, data)` | `Promise<void>` | 按白名单写回 done 状态 |
| `fail` | `(recordId, requestId, errorCode)` | `Promise<void>` | 写回 failed 状态 |

写回以 `requestId` 做 CAS 条件，旧请求迟到不覆盖被接管的新状态。

### `createQuotaManager<TTier>(options)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `store` | `QuotaStore` | 存储适配器，接口定义于 `cloudsdkone/contracts`（含 `get` / `insert` / `inc` / `incWhereLessThan` / `decIfExists` / `remove`，字段见第十节）；本包实际调用 `get` / `insert` / `incWhereLessThan` / `decIfExists` / `remove`，`inc` 未被使用 |
| `limits` | `Readonly<Record<TTier, number>>` | 各档日限额 |
| `scarceTiers` | `readonly TTier[]` | 稀缺档集合，走「预留 → 执行 → 回滚」 |
| `quotaId` | `(tier, now) => string` | 主计数主键派生 |
| `reserveId` | `(tier, idempotencyKey, now) => string` | 预留记录主键派生 |
| `nextDayExpiry` | `(now: number) => number` | 记录过期时间 |
| `secondsUntilNextDay` | `(now: number) => number` | 重试等待秒数 |
| `limited` | `(retryAfterSeconds, message) => Error` | 超限错误构造器 |
| `noQuotaMessage` | `(tier: TTier) => string` | 无额度文案 |

**返回值**：`QuotaManager<TTier>`，提供 `consume(tier, idempotencyKey): Promise<QuotaClaim>`（返回含 `release()` 的回滚句柄）与 `readCount(tier): Promise<number>`。所有档位统一用条件自增原子判限，回滚用条件自减，文档不存在或计数为 0 时不写入。

### `createCircuitBreaker(options)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `store` | `CircuitStore` | 存储适配器，接口定义于 `cloudsdkone/contracts`（含 `get` / `set` / `insert` / `updateWhere` / `remove`，字段见第十节）；本包实际调用 `get` / `insert` / `updateWhere` / `remove`，`set` 未被使用 |
| `cacheTtlMs` | `number` | 状态缓存 TTL |
| `recordId` | `(scope: string) => string` | 主键派生 |
| `openDurationMs` | `(kind, errcode) => number \| null` | 各类型失败的打开时长；`null` 表示不熔断 |
| `networkFailureThreshold` | `number` | 网络错误连续失败阈值 |
| `networkFailureMs` | `number` | 网络错误打开时长 |
| `probeTimeoutMs` | `number` | 半开探测超时 |
| `circuitOpen` | `(retryAfterSeconds: number) => Error` | 熔断中错误构造器 |

**返回值**：`CircuitBreaker`，提供：

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `assertClosed` | `(scopes: readonly string[])` | `Promise<void>` | 熔断中抛错；到期仅放行一个探测请求 |
| `success` | `(scopes: readonly string[])` | `Promise<void>` | 清除熔断记录 |
| `failure` | `(scopes, errcode, kind)` | `Promise<void>` | 累计失败，达阈值打开；首次写入用原子 `insert` |
| `reset` | `()` | `void` | 清空本地缓存 |

`CircuitFailureKind` 取 `'permission' | 'quota' | 'network' | 'business'`，由调用方决定失败分类。

---

## 八、跨函数契约（`shared/`）

### `envelope`

V4 四字段包络：`requestId` 必填；成功带 `result`，失败带 `code`/`message`，不输出 `ok`/`action`/`meta` 等扩展字段。

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `okResponse` | `(requestId, result)` | `FunctionResponse<TResult>` | 成功包络，只带 `result` 与 `requestId` |
| `failResponse` | `(requestId, code, message)` | `FunctionResponse<never, TCode>` | 业务失败包络，只带 `code`/`message`/`requestId` |
| `internalResponse` | `(requestId, message)` | `FunctionResponse<never, 'INTERNAL_ERROR'>` | 顶层异常兜底，不携带内部细节 |

`FunctionResponse<TResult, TCode>` 字段：`requestId`、`result?`、`code?`、`message?`；`FunctionError<TCode>` 只含 `code` 与 `message`，供错误归一与设备鉴权复用。

### `error-normalizer`

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `createEnvelopeNormalizer` | `(options: { mapError, fallback })` | `(error, scope) => NormalizedFailure<TPayload>` | `mapError` 抛错时改走 `fallback`；两者都失败由入口工厂二次兜底接管 |

`EnvelopeNormalizerOptions<TPayload, TScope>` 字段（均只读）：`mapError: (error: unknown, scope: TScope) => NormalizedFailure<TPayload>`（业务错误映射）、`fallback: (error: unknown, scope: TScope) => NormalizedFailure<TPayload>`（兜底构造）。`NormalizedFailure<TPayload>` 字段：`status: number`、`payload: TPayload`。

### `function-context`

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `parseFunctionContext` | `(context: unknown)` | `FunctionContext` | 把云函数入口第二参数（平台 context）经官方 `@cloudbase/js-sdk` 的 `parseContext` 归一；无 context、非对象或解析抛错均返回空对象，结果用于填充 `ScopeSeed.context` |

`FunctionContext` 字段（均只读可选）：`request_id?: string`、`memory_limit_in_mb?: number`、`time_limit_in_ms?: number`、`function_version?: string`、`function_name?: string`、`namespace?: string`，只保留字符串与数值型运行时字段，不把 `environ` / `environment` 等变量带入响应或日志。

### `request-log`

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `createConsoleRequestLogger` | `(scope: string, sink?: Pick<Console, 'log'>)`，`sink` 默认 `console` | `RequestLogger` | 输出单行 JSON，字段固定为 `scope`（函数标签，来自首参）加 `requestId` / `status` / `ok` / `durationMs` / `errorCode` / `clientIp` / `clientId` / `action` / `method` / `path` / `bodyBytes`，不得写入请求体、请求头、令牌或环境变量 |

`RequestLogger` 为 `(entry: RequestLogEntry) => void`；`RequestLogEntry` 字段（均只读）：`requestId: string`、`status: number`、`ok: boolean`、`durationMs: number`、`errorCode: string | null`、`clientIp: string | null`、`clientId: string | null`、`action: string`、`method: string`、`path: string`、`bodyBytes: number`。

### `env-probe`

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `probeEnv` | `(env: Record<string, string \| undefined>, spec: EnvProbeSpec)` | `EnvProbeResult` | 按必填/可选清单判定配置就绪度；只返回缺失项名称，绝不回显取值 |

`EnvProbeSpec` 字段：`required?`、`optional?`、`validate?`。`EnvProbeResult` 字段：`ready`、`missingKeys`。

### 常量与判定

| 模块 | 导出 | 类型 | 用途 |
|------|------|------|------|
| `collections` | `SHARED_COLLECTIONS` | `{ clients, pairings, sessions, nonces }` | 共享鉴权集合名（`cb_` 前缀） |
| `number` | `isStrictPositiveInt(raw)` | `(string) => boolean` | 严格正整数判定，拒绝宽松截断与安全整数溢出 |

---

## 九、HTTP 适配层（`http/server`，单独导入）

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `startHttpServer` | `(entry: HttpEntry, port = 9000)` | `Server` | 启动 SCF Web 函数 HTTP 服务，监听 `0.0.0.0`；请求体硬上限 8 MiB，慢连接 30 秒超时 |
| `toHttpEvent` | `(request: IncomingMessage)` | `Promise<HttpEvent>` | 把 Node 请求归一为平台事件；path 与 query 拆开填充，来源 IP 只取 socket |
| `writeResponse` | `(response: ServerResponse, result: HttpResponse)` | `void` | 校验全部响应头后写回；头名/头值非法时整条拒绝 |

适配层自身异常经 `renderResponse` 与 `internalResponse` 输出 V4 四字段兜底包络，只回固定文案，不回显原始错误文本。

---

## 十、类型索引

`middleware` 汇总出口导出的类型：`CompletionInput`、`HttpFunctionOptions`、`RenderInput`、`ScopeSeed`、`CacheRead`、`TtlCache`、`TtlCacheOptions`、`JsonShapeLimits`、`RequestBuildOptions`、`CloudFunctionRequest`、`DispatchResult`、`HttpEvent`、`HttpResponse`、`RequestScopeBase`、`HttpGuard`、`RateLimiter`、`RateLimiterOptions`、`LockoutTable`、`LockoutTableOptions`、`WindowCounter`、`WindowCounterOptions`、`IdempotencyManager`、`IdempotencyOptions`、`IdempotencyStore`、`ClaimOutcome`、`IdempotencyStatus`、`CircuitBreaker`、`CircuitBreakerOptions`、`CircuitStore`、`CircuitRecord`、`CircuitFailureKind`、`QuotaManager`、`QuotaOptions`、`QuotaStore`、`QuotaClaim`、`QuotaTier`。

`core` 出口导出的类型与类：`DefineFunctionOptions`、`RouteContext`、`RouteDefinition`、`RouteHandler`、`PipelineContext`、`PipelineMiddleware`、`RouteLookup`、`RouteMatch`、`RouteMiss`、`RouteTable`、`Scheduler`、`SchedulerOptions`、`SchedulerSummary`、`ScheduledTask`、`TaskContext`、`TaskFailure`、`TaskLockStore`、`TaskResult`、`TaskSkipReason`、`TaskStatus`、`TimerEvent`，以及错误类 `TimerEventError`（`core/index.ts` 与 `core/timer.ts` 导出，构造签名见第一节）。

`middleware` 与 `core` 出口的全部类型（含各接口字段、可选性、用途）逐项如下。表中「可选」为「是」的字段在源码中带 `?`；函数式类型以单个「成员」行给出签名。

#### `middleware` 出口类型

| 类型 | 字段 / 成员 | 类型 | 可选 | 用途 |
|------|-------------|------|------|------|
| `ScopeSeed` | `requestId` | `string` | 否 | 请求 ID，解析前由工厂生成 |
| `ScopeSeed` | `startedAt` | `number` | 否 | 起始时间戳（毫秒） |
| `ScopeSeed` | `context` | `FunctionContext` | 是 | 经 `parseFunctionContext` 归一的平台上下文，无 context 时为空对象 |
| `CompletionInput<TScope, TPayload>` | `scope` | `TScope` | 否 | 本次请求作用域 |
| `CompletionInput` | `result` | `DispatchResult<TPayload>` | 否 | 分发结果 |
| `CompletionInput` | `method` | `string` | 否 | 归一化方法，解析失败为空串 |
| `CompletionInput` | `path` | `string` | 否 | 剥前缀后路径，解析失败为空串 |
| `RenderInput<TScope, TPayload>` | `result` | `DispatchResult<TPayload>` | 否 | 分发结果 |
| `RenderInput` | `scope` | `TScope` | 否 | 本次请求作用域 |
| `RenderInput` | `extraHeaders` | `Readonly<Record<string, string>>` | 否 | CORS 与钩子附加头 |
| `RenderInput` | `securityHeaders` | `Readonly<Record<string, string>>` | 否 | 默认 `DEFAULT_SECURITY_HEADERS` |
| `HttpFunctionOptions<TScope, TPayload>` | `createScope` | `(seed: ScopeSeed, runtimeContext?: unknown) => TScope` | 否 | 作用域工厂 |
| `HttpFunctionOptions` | `dispatch` | `(request, scope) => Promise<DispatchResult<TPayload>>` | 否 | 业务分发入口 |
| `HttpFunctionOptions` | `normalizeError` | `(error, scope) => DispatchResult<TPayload>` | 否 | 异常归一，必须返回 |
| `HttpFunctionOptions` | `guards` | `readonly HttpGuard<TScope>[]` | 是 | 前置守卫，默认空 |
| `HttpFunctionOptions` | `pathPrefix` | `string` | 是 | 挂载前缀，默认 `''` |
| `HttpFunctionOptions` | `securityHeaders` | `Readonly<Record<string, string>>` | 是 | 整套安全头覆盖 |
| `HttpFunctionOptions` | `corsOrigins` | `readonly string[] \| (() => readonly string[])` | 是 | 来源白名单，默认空 |
| `HttpFunctionOptions` | `createRequestId` | `() => string` | 是 | 请求 ID 生成器 |
| `HttpFunctionOptions` | `digestBody` | `(rawBody: string) => string` | 是 | 请求体摘要 |
| `HttpFunctionOptions` | `maxBodyBytes` | `number` | 是 | 请求体字节上限 |
| `HttpFunctionOptions` | `resolveClientIp` | `(event: unknown) => string \| null` | 是 | 来源 IP 解析 |
| `HttpFunctionOptions` | `resolveResponseHeaders` | `(result, scope) => Readonly<Record<string, string>> \| undefined` | 是 | 按结果附加头 |
| `HttpFunctionOptions` | `render` | `(input: RenderInput) => HttpResponse` | 是 | 响应渲染出口 |
| `HttpFunctionOptions` | `onCompleted` | `(input: CompletionInput) => void \| Promise<void>` | 是 | 完成钩子 |
| `HttpFunctionOptions` | `shouldAwaitCompletion` | `boolean` | 是 | 是否等待完成钩子，默认 `false` |
| `CacheRead<T>` | `hit` | `true \| false` | 否 | 判别字段，命中只看有效性 |
| `CacheRead<T>` | `fresh` | `T \| null` | 否 | 命中时为 `T`，未命中恒为 `null` |
| `CacheRead<T>` | `stale` | `T \| null` | 否 | 保留最后值供降级 |
| `TtlCache<T>` | `read` | `(key: string) => CacheRead<T>` | 否 | 读取缓存 |
| `TtlCache<T>` | `getOrLoad` | `(key: string, loader: () => Promise<T>) => Promise<T>` | 否 | 读取或回源，并发合并 |
| `TtlCache<T>` | `set` | `(key: string, value: T) => void` | 否 | 写入并刷新有效期 |
| `TtlCache<T>` | `expire` | `(key: string) => void` | 否 | 单键过期但保留值 |
| `TtlCache<T>` | `expireAll` | `() => void` | 否 | 全部键过期但保留值 |
| `TtlCache<T>` | `invalidate` | `(key: string) => void` | 否 | 删除键，下次必须回源 |
| `TtlCache<T>` | `clear` | `() => void` | 否 | 清空全部键 |
| `TtlCacheOptions` | `maxEntries` | `number` | 是 | 键容量上限，默认 10000 |
| `JsonShapeLimits` | `maxDepth` | `number` | 是 | 嵌套层级上限，默认 `DEFAULT_MAX_JSON_DEPTH` |
| `JsonShapeLimits` | `maxKeys` | `number` | 是 | 键数量上限，默认 `DEFAULT_MAX_JSON_KEYS` |
| `RequestBuildOptions` | `pathPrefix` | `string` | 否 | 挂载前缀 |
| `RequestBuildOptions` | `requestId` | `string` | 否 | 请求 ID |
| `RequestBuildOptions` | `startedAt` | `number` | 否 | 起始时间戳 |
| `RequestBuildOptions` | `digestBody` | `((rawBody: string) => string) \| undefined` | 否 | 请求体摘要钩子 |
| `RequestBuildOptions` | `resolveClientIp` | `(event: unknown) => string \| null` | 否 | 来源 IP 解析 |
| `RequestBuildOptions` | `maxBodyBytes` | `number \| undefined` | 否 | 字节上限，`undefined` 表示不限制 |
| `HttpEvent` | `httpMethod` | `string` | 是 | 请求方法 |
| `HttpEvent` | `path` | `string` | 是 | 请求路径 |
| `HttpEvent` | `headers` | `Record<string, string \| undefined>` | 是 | 请求头 |
| `HttpEvent` | `queryString` | `Record<string, string \| undefined>` | 是 | 查询串 |
| `HttpEvent` | `body` | `string \| null` | 是 | 请求体原文 |
| `HttpEvent` | `isBase64Encoded` | `boolean` | 是 | 请求体是否 base64 |
| `HttpEvent` | `requestContext` | `unknown` | 是 | 平台网关上下文 |
| `HttpResponse` | `statusCode` | `number` | 否 | HTTP 状态码 |
| `HttpResponse` | `headers` | `Record<string, string>` | 否 | 响应头 |
| `HttpResponse` | `body` | `string` | 否 | 响应体 |
| `HttpResponse` | `isBase64Encoded` | `boolean` | 否 | 响应体是否 base64 |
| `CloudFunctionRequest` | `event` | `unknown` | 否 | 平台原始事件 |
| `CloudFunctionRequest` | `requestId` | `string` | 否 | 请求 ID |
| `CloudFunctionRequest` | `startedAt` | `number` | 否 | 起始时间戳 |
| `CloudFunctionRequest` | `method` | `string` | 否 | 已转大写的方法 |
| `CloudFunctionRequest` | `rawPath` | `string` | 否 | 去查询串、未剥前缀的路径 |
| `CloudFunctionRequest` | `path` | `string` | 否 | 去查询串并剥前缀后的路径 |
| `CloudFunctionRequest` | `headers` | `Record<string, string>` | 否 | 头键小写，可变 |
| `CloudFunctionRequest` | `query` | `Record<string, string>` | 否 | 归一查询串 |
| `CloudFunctionRequest` | `rawBody` | `string` | 否 | 解码后请求体 |
| `CloudFunctionRequest` | `bodyBytes` | `number` | 否 | UTF-8 字节数 |
| `CloudFunctionRequest` | `bodyDigest` | `string` | 否 | 请求体摘要，未注入为空串 |
| `CloudFunctionRequest` | `clientIp` | `string \| null` | 否 | 来源 IP |
| `DispatchResult<TPayload>` | `status` | `number` | 否 | HTTP 状态码 |
| `DispatchResult<TPayload>` | `payload` | `TPayload` | 否 | 业务载荷 |
| `RequestScopeBase` | `requestId` | `string` | 否 | 请求 ID |
| `RequestScopeBase` | `startedAt` | `number` | 否 | 起始时间戳 |
| `RequestScopeBase` | `clientIp` | `string \| null` | 否 | 来源 IP |
| `RequestScopeBase` | `bodyBytes` | `number` | 否 | 请求体字节数 |
| `RequestScopeBase` | `bodyDigest` | `string` | 否 | 请求体摘要 |
| `HttpGuard<TScope>` | （函数类型） | `(request: CloudFunctionRequest, scope: TScope) => void \| Promise<void>` | — | 前置守卫，抛错即中断 |
| `RateLimiter` | `take` | `(key: string, qps: number, burst: number) => void` | 否 | 消费一枚令牌 |
| `RateLimiter` | `reset` | `() => void` | 否 | 清空全部桶 |
| `RateLimiterOptions` | `maxEntries` | `number` | 是 | 桶容量上限 |
| `RateLimiterOptions` | `limited` | `(retryAfterSeconds: number) => Error` | 否 | 超限错误构造器 |
| `LockoutTable` | `lockedUntil` | `(key: string) => number \| null` | 否 | 读取锁定截止时间 |
| `LockoutTable` | `lock` | `(key: string, lockedUntil: number) => void` | 否 | 设置锁定 |
| `LockoutTable` | `clear` | `() => void` | 否 | 清空全部键 |
| `LockoutTableOptions` | `maxEntries` | `number` | 是 | 键容量上限 |
| `WindowCounter` | `bump` | `(key: string, windowMs: number) => number` | 否 | 打点并返回窗口内次数 |
| `WindowCounter` | `reset` | `(key: string) => void` | 否 | 清空单键 |
| `WindowCounter` | `clear` | `() => void` | 否 | 清空全部键 |
| `WindowCounterOptions` | `maxEntries` | `number` | 是 | 键容量上限 |
| `IdempotencyManager` | `claim` | `(clientId, action, key, requestId) => Promise<ClaimOutcome>` | 否 | 三态占位 |
| `IdempotencyManager` | `complete` | `(recordId, requestId, action, data) => Promise<void>` | 否 | 写回 done |
| `IdempotencyManager` | `fail` | `(recordId, requestId, errorCode) => Promise<void>` | 否 | 写回 failed |
| `IdempotencyOptions` | `store` | `IdempotencyStore` | 否 | 存储适配器 |
| `IdempotencyOptions` | `recordId` | `(clientId, action, key) => string` | 否 | 主键派生 |
| `IdempotencyOptions` | `stuckMs` | `number` | 否 | pending 超时阈值 |
| `IdempotencyOptions` | `expiry` | `(now: number) => number` | 否 | 过期时间字段值 |
| `IdempotencyOptions` | `missingKey` | `() => Error` | 否 | 缺键错误 |
| `IdempotencyOptions` | `conflict` | `(retryAfterSeconds: number) => Error` | 否 | 并发冲突错误 |
| `IdempotencyOptions` | `onStuck` | `(id: string) => void` | 否 | pending 超时告警 |
| `IdempotencyOptions` | `replayFields` | `(action: string) => readonly string[]` | 否 | 回放字段白名单 |
| `IdempotencyStore` | `get` | `(id: string) => Promise<Record<string, unknown> \| null>` | 否 | 读取记录 |
| `IdempotencyStore` | `insert` | `(id: string, value: Record<string, unknown>) => Promise<boolean>` | 否 | 不存在则创建 |
| `IdempotencyStore` | `set` | `(id: string, value: Record<string, unknown>) => Promise<void>` | 否 | 无条件写入（本包未用） |
| `IdempotencyStore` | `replaceWhere` | `(id, condition, value) => Promise<boolean>` | 否 | 条件写入，返回是否命中 |
| `ClaimOutcome` | `kind='claim'` | `{ recordId: string; requestId: string }` | 否 | 占位成功 |
| `ClaimOutcome` | `kind='replay'` | `{ data: Record<string, unknown> }` | 否 | 命中回放 |
| `ClaimOutcome` | `kind='conflict'` | `{ retryAfterSeconds: number }` | 否 | 并发冲突 |
| `IdempotencyStatus` | （字符串联合） | `'pending' \| 'done' \| 'failed'` | — | 幂等记录状态 |
| `CircuitBreaker` | `assertClosed` | `(scopes: readonly string[]) => Promise<void>` | 否 | 熔断中抛错 |
| `CircuitBreaker` | `success` | `(scopes: readonly string[]) => Promise<void>` | 否 | 清除熔断记录 |
| `CircuitBreaker` | `failure` | `(scopes, errcode, kind) => Promise<void>` | 否 | 累计失败 |
| `CircuitBreaker` | `reset` | `() => void` | 否 | 清空本地缓存 |
| `CircuitBreakerOptions` | `store` | `CircuitStore` | 否 | 存储适配器 |
| `CircuitBreakerOptions` | `cacheTtlMs` | `number` | 否 | 状态缓存 TTL |
| `CircuitBreakerOptions` | `recordId` | `(scope: string) => string` | 否 | 主键派生 |
| `CircuitBreakerOptions` | `openDurationMs` | `(kind: CircuitFailureKind, errcode: number \| null) => number \| null` | 否 | 各类型打开时长 |
| `CircuitBreakerOptions` | `networkFailureThreshold` | `number` | 否 | 网络错误连续失败阈值 |
| `CircuitBreakerOptions` | `networkFailureMs` | `number` | 否 | 网络错误打开时长 |
| `CircuitBreakerOptions` | `probeTimeoutMs` | `number` | 否 | 半开探测超时 |
| `CircuitBreakerOptions` | `circuitOpen` | `(retryAfterSeconds: number) => Error` | 否 | 熔断中错误构造器 |
| `CircuitStore` | `get` | `(id: string) => Promise<Record<string, unknown> \| null>` | 否 | 读取记录 |
| `CircuitStore` | `set` | `(id: string, value: Record<string, unknown>) => Promise<void>` | 否 | 无条件写入（本包未用） |
| `CircuitStore` | `insert` | `(id: string, value: Record<string, unknown>) => Promise<boolean>` | 否 | 不存在则创建 |
| `CircuitStore` | `updateWhere` | `(id, condition, value) => Promise<number>` | 否 | 条件更新，返回命中数 |
| `CircuitStore` | `remove` | `(id: string) => Promise<number>` | 否 | 删除记录 |
| `CircuitRecord` | `state` | `CircuitState` | 否 | 熔断状态 |
| `CircuitRecord` | `until` | `number` | 否 | 状态到期时间戳 |
| `CircuitRecord` | `failures` | `number` | 否 | 连续失败数 |
| `CircuitRecord` | `openedAt` | `number` | 否 | 打开时间戳 |
| `CircuitRecord` | `updatedAt` | `number` | 否 | 更新时间戳 |
| `CircuitFailureKind` | （字符串联合） | `'permission' \| 'quota' \| 'network' \| 'business'` | — | 失败分类 |
| `QuotaManager<TTier>` | `consume` | `(tier: TTier, idempotencyKey: string \| null) => Promise<QuotaClaim>` | 否 | 占用额度 |
| `QuotaManager<TTier>` | `readCount` | `(tier: TTier) => Promise<number>` | 否 | 读取计数 |
| `QuotaOptions<TTier>` | `store` | `QuotaStore` | 否 | 存储适配器 |
| `QuotaOptions` | `limits` | `Readonly<Record<TTier, number>>` | 否 | 各档日限额 |
| `QuotaOptions` | `scarceTiers` | `readonly TTier[]` | 否 | 稀缺档集合 |
| `QuotaOptions` | `quotaId` | `(tier, now) => string` | 否 | 主计数主键派生 |
| `QuotaOptions` | `reserveId` | `(tier, idempotencyKey, now) => string` | 否 | 预留主键派生 |
| `QuotaOptions` | `nextDayExpiry` | `(now: number) => number` | 否 | 记录过期时间 |
| `QuotaOptions` | `secondsUntilNextDay` | `(now: number) => number` | 否 | 重试等待秒数 |
| `QuotaOptions` | `limited` | `(retryAfterSeconds, message) => Error` | 否 | 超限错误构造器 |
| `QuotaOptions` | `noQuotaMessage` | `(tier: TTier) => string` | 否 | 无额度文案 |
| `QuotaStore` | `get` | `(id: string) => Promise<Record<string, unknown> \| null>` | 否 | 读取记录 |
| `QuotaStore` | `insert` | `(id: string, value: Record<string, unknown>) => Promise<boolean>` | 否 | 不存在则创建 |
| `QuotaStore` | `inc` | `(id, field, delta, initial) => Promise<void>` | 否 | 自增并建初值（本包未用） |
| `QuotaStore` | `incWhereLessThan` | `(id, field, delta, limit) => Promise<number>` | 否 | 条件自增，返回命中数 |
| `QuotaStore` | `decIfExists` | `(id: string, field: string) => Promise<number>` | 否 | 条件自减 |
| `QuotaStore` | `remove` | `(id: string) => Promise<number>` | 否 | 删除记录 |
| `QuotaClaim` | `release` | `() => Promise<void>` | 否 | 回滚句柄，幂等 |
| `QuotaTier` | （字符串别名） | `string` | — | 配额档位类型 |

`IdempotencyStore`、`QuotaStore`、`CircuitStore` 三个接口的完整定义来自外部包 `cloudsdkone/contracts`；本包只在 `security/*` 文件重导出，表中已逐字段列出。

#### `core` 出口类型

| 类型 | 字段 / 成员 | 类型 | 可选 | 用途 |
|------|-------------|------|------|------|
| `DefineFunctionOptions<TScope, TPayload>` | `routes` | `readonly RouteDefinition<TScope, TPayload>[]` | 否 | 路由声明 |
| `DefineFunctionOptions` | `middlewares` | `readonly PipelineMiddleware<TScope>[]` | 是 | 洋葱模型管道 |
| `DefineFunctionOptions` | `onMiss` | `(ctx, miss) => DispatchResult<TPayload> \| Promise<DispatchResult<TPayload>>` | 否 | 未命中处理 |
| `RouteContext<TScope>` | （继承） | `PipelineContext<TScope>` | 否 | 继承请求与作用域 |
| `RouteContext` | `params` | `Readonly<Record<string, string>>` | 否 | 动态段参数 |
| `RouteDefinition<TScope, TPayload>` | `method` | `string` | 否 | 请求方法 |
| `RouteDefinition` | `path` | `string` | 否 | 路径模式 |
| `RouteDefinition` | `handler` | `RouteHandler<TScope, TPayload>` | 否 | 路由处理器 |
| `RouteDefinition` | `guards` | `readonly HttpGuard<TScope>[]` | 是 | 路由级守卫 |
| `RouteHandler<TScope, TPayload>` | （函数类型） | `(ctx: RouteContext<TScope>) => DispatchResult<TPayload> \| Promise<DispatchResult<TPayload>>` | — | 同步或异步处理器 |
| `PipelineContext<TScope>` | `request` | `CloudFunctionRequest` | 否 | 归一化请求 |
| `PipelineContext<TScope>` | `scope` | `TScope` | 否 | 业务作用域 |
| `PipelineMiddleware<TScope>` | （函数类型） | `(ctx: PipelineContext<TScope>, next: () => Promise<void>) => Promise<void>` | — | 中间件，`next()` 继续 |
| `RouteLookup<TValue>` | （判别联合） | `{ hit: RouteMatch<TValue> } \| { miss: RouteMiss }` | — | 命中或未命中 |
| `RouteMatch<TValue>` | `value` | `TValue` | 否 | 命中的注册值 |
| `RouteMatch<TValue>` | `params` | `Readonly<Record<string, string>>` | 否 | 动态段参数 |
| `RouteMiss` | `status` | `404 \| 405` | 否 | 未命中状态码 |
| `RouteMiss` | `allowed` | `readonly string[]` | 否 | 允许方法集合，405 时给出 |
| `RouteTable<TValue>` | `register` | `(method: string, pattern: string, value: TValue) => void` | 否 | 注册路由 |
| `RouteTable<TValue>` | `lookup` | `(method: string, path: string) => RouteLookup<TValue>` | 否 | 查找路由 |
| `Scheduler` | `handleTimer` | `(event: unknown) => Promise<SchedulerSummary>` | 否 | 处理一次定时触发 |
| `SchedulerOptions` | `tasks` | `readonly ScheduledTask[]` | 否 | 任务声明 |
| `SchedulerOptions` | `lockStore` | `TaskLockStore` | 否 | 认领存储适配器 |
| `SchedulerOptions` | `now` | `() => number` | 是 | 时钟函数，默认 `Date.now` |
| `SchedulerSummary` | `triggerName` | `string` | 否 | 触发器名称 |
| `SchedulerSummary` | `scheduledAt` | `number` | 否 | 计划触发时间戳 |
| `SchedulerSummary` | `startedAt` | `number` | 否 | 执行起始时间戳 |
| `SchedulerSummary` | `durationMs` | `number` | 否 | 执行耗时 |
| `SchedulerSummary` | `results` | `readonly TaskResult[]` | 否 | 逐任务结果 |
| `SchedulerSummary` | `ok` | `boolean` | 否 | 全部任务均未失败 |
| `ScheduledTask` | `name` | `string` | 否 | 任务名，仅字母数字下划线连字符 |
| `ScheduledTask` | `intervalMs` | `number` | 否 | 最小执行间隔（正数） |
| `ScheduledTask` | `shouldRun` | `(scheduledAt: number) => boolean` | 是 | 时间窗口判定 |
| `ScheduledTask` | `run` | `(context: TaskContext) => void \| Promise<void>` | 否 | 任务主体 |
| `TaskContext` | `name` | `string` | 否 | 任务名 |
| `TaskContext` | `triggerName` | `string` | 否 | 触发器名称 |
| `TaskContext` | `scheduledAt` | `number` | 否 | 计划触发时间戳 |
| `TaskContext` | `slot` | `number` | 否 | 时间片起点 |
| `TaskFailure` | `code` | `string` | 否 | 归一错误码，兜底 `LOCK_FAILED` / `TASK_FAILED` |
| `TaskFailure` | `message` | `string` | 否 | 脱敏错误消息 |
| `TaskLockStore` | `tryAcquire` | `(id: string, owner: string, expiresAt: number) => Promise<boolean>` | 否 | 认领时间片 |
| `TaskLockStore` | `release` | `(id: string, owner: string) => Promise<boolean>` | 否 | 条件释放认领 |
| `TaskResult` | `name` | `string` | 否 | 任务名 |
| `TaskResult` | `status` | `TaskStatus` | 否 | 执行状态 |
| `TaskResult` | `durationMs` | `number` | 否 | 执行耗时 |
| `TaskResult` | `skippedReason` | `TaskSkipReason` | 是 | 跳过原因 |
| `TaskResult` | `error` | `TaskFailure` | 是 | 失败摘要 |
| `TaskSkipReason` | （字符串联合） | `'notDue' \| 'locked'` | — | 跳过原因 |
| `TaskStatus` | （字符串联合） | `'executed' \| 'skipped' \| 'failed'` | — | 任务执行状态 |
| `TimerEvent` | `triggerName` | `string` | 否 | 触发器名称 |
| `TimerEvent` | `scheduledAt` | `number` | 否 | 计划触发时间戳 |
| `TimerEvent` | `scheduledTime` | `string` | 否 | 平台原始时间文本 |
| `TimerEvent` | `message` | `string` | 否 | 触发器消息，未配置为空串 |

`TaskLockStore` 的完整定义来自外部包 `cloudsdkone/contracts`，由 `core/scheduler.ts` 重导出。

#### 文件级导出（不经汇总出口）

以下符号由各源文件直接导出，未进入 `middleware/index.ts` 或 `core/index.ts` 汇总出口，供内部或专门场景使用：

| 类型 / 常量 / 函数 | 来源文件 | 成员 / 取值 | 用途 |
|--------------------|----------|-------------|------|
| `CircuitState` | `security/circuit-breaker.ts` | `'closed' \| 'open' \| 'probing'` | 熔断状态；`closed` 表示已累计但未达阈值、不拦截请求 |
| `QuotaCount` | `security/quota.ts` | `count: number` | 配额记录的收窄形状 |
| `DEFAULT_MAX_ENTRIES` | `bounded-table.ts` | `10000` | 实例映射表默认容量上限 |
| `isValidHeaderName(name)` | `http/response.ts` | `(string) => boolean` | RFC 7230 token 与无控制字符校验 |
| `isValidHeaderValue(value)` | `http/response.ts` | `(string) => boolean` | 头值无 C0/DEL/C1 控制字符校验 |
| `readEventHeader(event, name)` | `http/response-headers.ts` | `(unknown, string) => string \| undefined` | 大小写不敏感读取原始事件头 |
| `readEventOrigin(event)` | `http/response-headers.ts` | `(unknown) => string \| undefined` | 读取 Origin 头 |
| `collectResponseHeaders(...)` | `http/response-headers.ts` | CORS 与附加头各自降级合并 | 收集响应增量头 |
| `upsertLruEntry(table, key, value)` | `bounded-table.ts` | `<T>(Map<string, T>, string, T) => void` | 删旧键后重插以刷新 LRU 顺序 |
| `evictOldestEntry(table)` | `bounded-table.ts` | `<T>(Map<string, T>) => void` | 淘汰最早插入的键 |
