# CloudBase 管理面能力包（`cloudfunctionone/admin-api`）

CloudBase 管理 API 与云开发用量聚合的源码包：TC3 签名调用、环境/套餐/资源点用量查询、缓存与熔断编排。零第三方运行时依赖，仅依赖 Node 内置 `node:crypto`、全局 `fetch` 与 `AbortSignal.timeout`，以及内部包 `runtime/src/middleware`（熔断器与副作用降级）。

包内不读取 `process.env`、不访问数据库；环境与凭据经配置对象传入，缓存与熔断存储由调用方注入。

## 接入方式

```ts
import { callTcbApi, createUsageCircuitBreaker, createUsageService } from 'cloudfunctionone/admin-api'
```

函数内按相对路径导入：`packages/admin-api/src`。

## API

| 导出 | 参数 | 返回值 | 说明 |
|------|------|--------|------|
| `callTcbApi<T extends Record<string, unknown>>(config, action, params?)` | `config: TcbApiConfig`、`action: string`、`params: T = {}` | `Promise<T>` | TC3-HMAC-SHA256 签名调用 `tcb.tencentcloudapi.com`，20 秒超时；HTTP 非 2xx 与 `Response.Error` 统一抛错，不回显上游原文 |
| `createUsageCircuitBreaker(circuitStore)` | `circuitStore: CircuitStore` | `CircuitBreaker` | 创建用量查询专用熔断器：网络错误连续 3 次打开 30 秒、限频类打开 60 秒、半开探测 10 秒；作用域名规范化为字母、数字、下划线与连字符（正则 `[^A-Za-z0-9_-]` 替换为 `-`） |
| `createUsageService(options)` | `options: UsageServiceOptions` | `UsageService` | 用量服务：`getInfo({ force? })` 聚合环境、套餐、资源点与模块消耗；普通调用 15 分钟缓存，force 至少间隔 60 秒打上游 |
| `classifyUpstreamFailure(error)` | `error: unknown` | `CircuitFailureKind` | 上游失败分类：`network` / `quota` / `permission` / `business` |

`createUsageService` 的 `options: UsageServiceOptions` 字段：`config`（`TcbApiConfig`）、`cache`（`UsageKvStore`，`read/write` 单键存储，键固定 `current`）、`breaker`（`CircuitBreaker`）。`CircuitBreaker` 类型由 `runtime/src/middleware` 定义，本包未重导出；调用方需从 `cloudfunctionone/runtime/middleware` 另行获取。`CircuitStore` 契约定义在 `cloudsdkone/contracts`。

## 用量服务行为

`UsageService.getInfo(options?: { force?: boolean }): Promise<CloudbaseInfoData>` 返回云开发信息 DTO。

- 缓存记录形状为 `{ type: 'current', data, createdAt }`，只缓存 `isLive=true` 的真实数据，`data` 写入前做 DTO 白名单收窄。
- 凭据缺失（`secretId` 或 `secretKey` 为 `null`）、熔断打开、上游失败或超时一律返回 `isLive=false` 的降级快照，`fetchedAt=0`，不写缓存。
- 熔断状态回写失败只降级，不影响本次响应。
- 缓存读写失败视为未命中/跳过写回，不影响主流程。
- 缓存有效期 15 分钟（`CACHE_TTL_MS`），force 最小间隔 60 秒（`FORCE_MIN_INTERVAL_MS`），熔断作用域 `usage:getInfo`。

## 类型索引

| 类型 | 字段 |
|---|---|
| `TcbApiConfig` | `envId`、`region`（`string \| null`）、`secretId`（`string \| null`）、`secretKey`（`string \| null`）、`secretToken`（`string \| null`） |
| `UsageKvStore` | `read(): Promise<Record<string, unknown> \| null>`、`write(value): Promise<void>` |
| `UsageServiceOptions` | `config: TcbApiConfig`、`cache: UsageKvStore`、`breaker: CircuitBreaker` |
| `UsageService` | `getInfo(options?: { force?: boolean }): Promise<CloudbaseInfoData>` |
| `CloudbaseInfoData` | `env`（`alias`/`maskedEnvId`/`status`/`region`/`packageId`/`packageName`）、`billing`（`packageFee`/`expireTime`/`isAutoRenew`）、`credits`（`periodStart`/`periodEnd`/`quota`/`packageUsed`/`packageResourceUsed`/`overage`/`historyUsed`/`remaining`/`isOverQuota`/`modules[]`）、`isLive`、`fetchedAt` |
| `CircuitFailureKind` | `'network' \| 'quota' \| 'permission' \| 'business'`（从 runtime 复用） |
