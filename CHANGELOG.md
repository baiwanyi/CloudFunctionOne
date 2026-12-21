# 变更日志

所有重要变更均记录于此。格式遵循 Keep a Changelog，版本号遵循语义化版本。

## [0.1.0] - 2026-12-21

### 新增

- 新增 `callFunctionV4`，支持 V4 调用签名、callback 透传与 `Result` 判别联合返回。
- 新增 `sendTemplateNotification` 与 `parseContext` Node 端能力，runtime 通过 `parseContext` 注入平台上下文。
- 新增 V4 四字段包络构造器 `okResponse` / `failResponse` / `internalResponse` 及 `FunctionResponse` / `FunctionError` 类型。

### 变更

- `sdk/` 迁出为同级 workspace 包 `cloudsdkone`，治理 store 契约由 SDK 单一定义，本仓通过 `cloudsdkone: workspace:*` 引用。
- `@cloudbase/js-sdk` 升级至 `4.1.0-beta.3`，两仓认证与类型口径统一为 `getUser()`。
- 云函数响应由六字段改为 V4 四字段 `{code, message, result, requestId}`，`result` 直接承载业务数据。
- GATEWAY 成败判定改为以官方是否返回 `result` 键（`hasResult`）为准。
- `CloudBaseConfig` 新增 `authMode` / `throw` 并透传官方 init，失败错误统一携带 `requestId`。
- 本地冒烟与 `cbf types` 生成器对齐 V4 包络，生成 V4 端点类型契约。
- 模板注册、脚手架、运行时与 CLI 文档统一改为 V4 包络与根工程命令口径。
- 确立运行时三层边界：`middleware` 承载 HTTP 传输，`shared` 承载 V4 契约、错误归一、日志与上下文解析，`device-auth` 承载设备域；禁止反向 import 与函数间引用。
- 统一云函数目录与命名规范：`index.ts` + `function.config.ts`，业务放 `lib/`，HTTP 触发自动生成 `server.js` / `scf_bootstrap`，环境变量经 `envKeys` 声明。
- 统一错误与日志口径：`createEnvelopeNormalizer` 保证归一不抛，`internalResponse` 兜底 `INTERNAL_ERROR`；请求日志只记录 `requestId` / `status` / `ok` / `durationMs` / `errorCode`，禁止写入敏感信息。
- 模板注册表声明 `trigger` / `params` / `returns` / `dependencies` / `errorHandling` / `logging` 六类元数据，13 项门禁覆盖目录、包络、运行时纯净、契约一致、函数隔离与模板规范。

### 修复

- 修正 `result` 为 `null` 或 `undefined` 时 GATEWAY 成功响应被误判为失败的问题。
- 修正默认认证模式下的登录态读取方式，移除不再适用的编译期断言与手写 SDK 补丁。

### 移除

- 移除仓库内 `sdk/` 目录及 `./sdk` / `./sdk/pg` 对外入口。
- 移除六字段包络及 `action` / `meta` / `errcode` / `retryable` / `retryAfterSeconds` 等扩展字段。
- 移除过时的 ADR 文档，相关内容统一纳入本文件。
- 移除 `docs/architecture.md` 与 `docs/getting-started.md`，内容分别并入本文件与 `README.md`。

## [0.0.5] - 2026-12-17

### 新增

- 新增 `packages/admin-api`，集中 `callTcbApi` 与用量聚合服务；`usage.service.ts` 改为薄适配层。
- 新增 `packages/wechat-mini` 小程序域包：能力白名单、固定域名客户端、access_token 管理、回调协议与业务方法（内容安全、订阅消息、二维码等）。
- 新增 `sdk/modules/pg/store`：单表 JSONB KV 存储及幂等/熔断/配额/锁定/令牌/任务锁适配器，真机后改为基于 `app.rdb().rpc()` 的 PostgREST RPC 实现。
- 新增 `packages/ai`：`generateText` / `generateJson` / `streamText`、模型回退与错误归一，配套 `cbf ai check`。
- 新增 `sdk/modules/storage/bucket-service.ts`（BucketStorageService）及对象路径校验；runtime 新增定时事件归一与调度器（`timer` / `scheduler`）。
- 新增 CLI `cbf pg list/check` 迁移目录校验，以及定时触发器的构建与部署同步。

### 变更

- SDK 增加微信小程序调用上下文 `getWechatMiniContext`，runtime 入口透传平台 context。
- 迁移目录统一为 `cloudbase/migrations`；定时方案改为 `pg_cron + tencentdb_scf` 调用 Event 函数（CBF/V2 不支持原生 timer 触发器）。
- 根 `package.json` 新增 `./admin-api` / `./wechat-mini` / `./ai` 等导出。

### 修复

- `getWechatMiniContext` 兼容对象形态 `environment` 并包装官方解析异常；`BucketStorageService.listPaths` 改读对象 `name` 字段。
- 修复 `app.rdb().rpc()` 将 `false` / `0` / `null` 归一为 `{}` 的问题，改用 jsonb 包装对象解包。

## [0.0.4] - 2026-12-16

### 变更

- 撤销为 runtime / device-auth / sdk 新增的子包 `package.json`，改由根 `package.json#exports` 暴露五个入口（`./runtime/core`、`./runtime/middleware`、`./runtime/shared/envelope`、`./runtime/shared/error-normalizer`、`./device-auth/crypto`）；消费端以单一 workspace 包引用。
- Options 配置云函数（P0 契约 / P1 数据层 / P2 后端）曾在本仓建立，后按最终决策迁回消费端，本仓仅保留框架与根 exports。

## [0.0.3] - 2026-12-05

### 新增

- 新增公众号凭据代理网关路由，后调整为 wechat 函数内的设备会话代理面：`/proxy/accounts/credentials`、`/proxy/accounts/sync`、`/proxy/invoke`。

### 变更

- 云函数与宿主间临时凭据协议头统一为 `x-cloudbase-tc-secret-id/key/token`；PG 默认应用名改为 `cloudbase-pg-sdk`。
- `/cloudbase/info` 凭据只读请求头，不再接受 query 回退。
- 移除接口版本标识：删除 `API_VERSION` 常量与 health 响应 `apiVersion` 字段。
- 公众号内容能力统一到 wechat 云函数，cloudbase 回归设备鉴权 / 配对 / 信息 / 平台治理。

### 修复

- 修复云开发信息始终返回降级快照 `isLive=false`：熔断器 `recordId` 含冒号导致文档 ID 非法，改为合规 ID 并将存储异常与熔断打开区分。
- 清空并按 `platform.init` 重建云端文档数据库与云函数集合。

### 移除

- 删除 `cbf cleanup functions/collections` 云端清理脚本命令。

## [0.0.2] - 2026-12-04

### 新增

- middleware 新增 IP 闸门、持久化日志、锁表与内部票据协议，以及令牌桶 / 配额 / 幂等 / 熔断四个治理工厂。
- 新增 `cbf smoke --device` 端到端设备链路、设备日配额接入、路由级守卫与分布式准入。
- 新增来源准入 NoSQL 规则（IP/CIDR 白黑名单）与请求日志落库，以及 `optionalEnvKeys` 可选环境变量机制。
- SDK 收敛为薄封装并新增云存储服务模块（图片处理、base64 校验）。

### 变更

- `packages/wechat-auth` 更名为 `packages/device-auth`，全仓清理公众号 / wechat 残留。
- health 与 cloudbase 按 runtime 中间件方式重建；部署移除"先删后建"，改为 `--force` 覆盖以避免服务中断。
- 确立运行时三层边界：middleware 承载 HTTP、shared 承载契约与错误归一、device-auth 承载设备域，禁止反向 import。
- 来源 IP 实测确认本环境网关不注入 IP；HSTS 由代码层注入完整基线。
- 多轮全链路审计（P0–P3、121 项）修复鉴权、会话、配额、幂等、熔断、路由解码、CORS、请求体上限等正确性与安全问题。
- 新增公众号中转服务方案并落地：新增 `packages/wechat-mp` 域包与 `cloudfunctions/wechat`（管理面 / 代理面 / 回调面）。

### 修复

- 修复 health 将 413 输入错误吞成 500、配额回滚 TOCTOU、幂等回放多套一层、会话宽限期并发、签名大写误判、熔断首次失败并发丢计数等问题。

### 移除

- 移除早期 wechat 链式代理（B2）相关代码：cloudbase 代理路由与治理装配、内部票据、动作表共享层、IP 闸门及公众号残留测试与运维脚本。

## [0.0.1] - 2026-12-03

### 新增

- 按 npm 包形态改造：包内仅随附 `.env.example`，真实 `.env` 由消费方持有，`prepare-env.mjs` 生成主密钥。
- `package.json` 移除 `private`，新增 `files` 白名单与 `cbf` bin 入口。

### 变更

- 统一项目根解析：`CBF_ROOT`（缺省 `process.cwd()`）为消费方项目根，默认取 cwd 下的 `cloudbase/` 子目录。
- 改为包内源模式：云函数源码统一从包内 `cloudfunctions/` 读取，消费端仅提供 `.env` 与契约产物，`sync` 改为只读列举。
- 产物目录由 `dist/` 改为 `.cloudbase/`，`cloudbaserc.json` 移入其中由构建生成。
- 构建源合并：包内 required 函数始终构建，optional 由 `CLOUDBASE_FUNCTIONS` 白名单决定，消费端自建函数全部参与。
- 部署改为先删后建，Web 函数强制 `--httpFn` + 路径并校正为 WEB_SCF。
- 可选参数改用代码默认值，从 `.env.example` 移除 `CLOUDBASE_OPS_MODE` / `CLOUDBASE_TEST_ENV_ID`。
