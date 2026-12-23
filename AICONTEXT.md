# CloudFunctionOne · AI 上下文参考

## 1. 定位与架构

把腾讯云开发云函数的中间件接线、事件适配、V4 四字段响应包络、错误归一、打包、产物自检与部署收敛为 `cbf` 命令链。开发者只维护 `cloudfunctions/<函数名>/`；框架自带函数随包分发、不复制。不要改动框架脚本、运行时包或已有函数来承载新业务。

前置条件：Node.js 24.11（运行时与本地集成测试均需 24.x）、pnpm 11+；所有命令用 pnpm 执行。pnpm 12 首次安装若报 `ERR_PNPM_IGNORED_BUILDS`（esbuild postinstall 被拦），`pnpm-workspace.yaml` 已声明 `allowBuilds`（pnpm 11）与 `onlyBuiltDependencies`（pnpm 12）；仍报错则执行一次 `pnpm approve-builds` 选择 esbuild。

| 路径 | 职责 |
|---|---|
| `packages/runtime/src/` | 零依赖运行时：编排层 + 中间件 + 定时调度 + 跨函数契约，构建时内联 |
| `packages/device-auth/src/` | 设备鉴权域：配对、会话、验签、授权 |
| `packages/wechat-mp/src/` | 微信公众号协议与接口能力 |
| `packages/wechat-mini/src/` | 微信小程序接口能力与 access_token 管理 |
| `packages/admin-api/src/` | CloudBase 管理 API 调用与用量聚合 |
| `packages/ai/src/` | AI 封装：文本/JSON/流式、主备回退、错误归一、模型预检 |
| `packages/cli/` | `cbf` 命令行 |
| `cloudfunctions/` | 框架自带函数：health（必选）、cloudbase（可选）、wechat（可选） |
| `scripts/` | build（env/打包/自检）、deploy（逐函数部署）、gate（门禁/覆盖率合并）、ops（运维） |
| `types/` | 端点契约，由 `cbf types` 生成 |
| `docs/` | 安全与方案文档 |
| `__tests__/` | 单元/集成测试、桩与测试向量 |

## 2. 核心契约（生成代码必须遵守）

### 2.1 响应包络 V4

所有分支经 `okResponse` / `failResponse` / `internalResponse` 构造：

- 成功：`{ result, requestId }`，`result` 直接承载业务数据，无 `result.result` 嵌套，无 `code/message`。
- 失败：`{ code, message, requestId }`，无 `result`。
- 禁止字段：`ok`、`action`、`meta`、`errcode`、`retryable`、`retryAfterSeconds`；不泄漏堆栈、上游英文 errmsg、密钥与环境 ID。

### 2.2 三层边界

- 入口 `index.ts`：只做作用域装配、守卫、路由分发、错误归一、完成日志；不拼 SQL、不调外部 API、不逐行处理业务规则。
- 业务 `lib/`：配置、存储、领域规则与 DTO；`process.env` 只允许出现在 `lib/config.ts`，入口与其它模块只消费解析后的配置对象。
- 共享层：通用能力上收 `packages/runtime/src/shared`；云函数间禁止相互 import，业务符号不得下沉到运行时包。

### 2.3 命名与配置

- 目录名 = `package.json#name` = `function.config.ts#name`（小写字母开头的 kebab-case）；函数名与 http path 用 `/<函数名>`。
- 需要 URL 直连才声明 http 触发；纯 `tcb fn invoke` / `callFunction` 调用不声明。
- `envKeys` / `optionalEnvKeys` 必须列全函数实际读取的环境变量，新增读取项必须登记，否则构建失败。
- `sync: 'required'` 始终构建；`sync: 'optional'` 需消费端列入 `CLOUDBASE_FUNCTIONS`。
- 根 `tsconfig.json` 已 include `cloudfunctions/**/*.ts`，不要单独调整 `rootDir` / `extends`。

### 2.4 入口骨架

用 `defineFunction` 声明路由，业务只负责 handler、作用域、错误归一与完成日志；事件解析、守卫链、响应渲染与 V4 包络由框架统一处理。参考 `cloudfunctions/health/index.ts`（单路由）与 `cloudfunctions/cloudbase/index.ts`（多路由 + 设备鉴权）。

```ts
import { defineFunction } from '../../packages/runtime/src/core'
import { createBaseScope, type DispatchResult } from '../../packages/runtime/src/middleware'

export const main = defineFunction<Scope, Payload>({
    createScope: createBaseScope,
    normalizeError: myNormalizer,
    routes: [{ method: 'GET', path: '/health', handler: (ctx): DispatchResult<Payload> => buildOk(ctx.scope) }],
    onMiss: (ctx, miss) => buildMiss(ctx.scope, miss.status, miss.allowed),
    onCompleted: ({ scope, result, method, path }) => logRequest({ scope, result, method, path }),
})
```

### 2.5 错误归一与日志

- `createEnvelopeNormalizer` 的 `mapError` 只做纯映射、不做 I/O；未知异常走 `internalResponse`；路由未命中为 404/405。
- 完成日志 `createConsoleRequestLogger('<scope>')`，在 `onCompleted` 输出 `requestId/status/ok/durationMs/errorCode`；落库审计由业务函数写集合，框架只做结构化日志。

## 3. 命令链

| 命令 | 用途 |
|---|---|
| `pnpm install` | 根目录唯一一次安装 |
| `pnpm run prepare:env` | 可选：单独初始化 `.env`（build/deploy 自动调用） |
| `pnpm run typecheck` / `lint` / `test` | 类型检查 / ESLint / 单元测试（js-sdk alias 到测试桩） |
| `pnpm run test:integration` | 集成测试，需 `CLOUDBASE_TEST_ENV_ID`，未设置全部跳过 |
| `pnpm run test:coverage` | 单元 + 集成 v8 覆盖率合并 |
| `pnpm run check:standards` | 规范门禁，失败非零退出 |
| `pnpm run build` / `verify:bundle` | 构建全部函数 / 产物自检 |
| `pnpm run cbf dev --only health --port 3000 -w` | 多函数网关，热重载，按 http 触发转发，端口占用自动顺延 |
| `pnpm run cbf invoke health --event '{"httpMethod":"GET","path":"/health"}'` | 直接调用 Event 形态函数 |
| `pnpm run cbf smoke --only health` | 进程内冒烟，只把 5xx、缺安全头、四字段包络缺失判失败 |
| `pnpm run cbf smoke --device` | 线上设备链路，需 `CLOUDBASE_APIKEY` + `CLOUDBASE_GATEWAY_BASE`（可用 `--base` 临时指定） |
| `pnpm run deploy` | prepare-env → 增量构建 → 定向自检 → 并发部署变更函数（核对产物摘要与云端 ModTime），需 `tcb login` |
| `pnpm run cbf deploy --only <fn> \| --all \| --force` | 单函数/含框架内建函数/强制重传；默认仅消费端函数，产物未变且云端 ModTime 一致时跳过 |
| `pnpm run cbf deploy --dry-run` | 仅预览，不构建不上传，标注预计跳过函数 |
| `pnpm run cbf sync --list` | 只读列出框架自带函数及策略 |
| `pnpm audit` | 依赖安全审计 |

`dev` / `invoke` / `smoke` 均不需网络与登录，但会注入 `.env`。

## 4. 新建函数流程

以 `cloudfunctions/health/` 为最小参考：`cp -R cloudfunctions/health cloudfunctions/myfn` 后逐项改写。

五件套：`function.config.ts`（唯一部署配置源）、`index.ts`（事件入口，导出 `main`）、`lib/`（函数私有逻辑，含唯一环境读取口 `config.ts`）、`package.json`、`tsconfig.json`、`README.md`。

配置示例（`function.config.ts`）：

```ts
import { defineFunctionConfig } from '../../packages/cli/src/config'

export default defineFunctionConfig({
    name: 'health',
    timeout: 60,
    memorySize: 1024,
    runtime: 'Nodejs24.11',
    triggers: [{ type: 'http', path: '/health' }],
    envKeys: [],
    optionalEnvKeys: ['CLOUDBASE_MASTER_KEY'],
    sync: 'required',
})
```

改写清单：

1. `package.json#name` 与目录名一致，`main` 保持 `index.ts`（不指向 `dist/`）。
2. `function.config.ts` 的 `name`、`triggers[].path`、`envKeys` / `optionalEnvKeys` 按真实接口调整。
3. `index.ts` 的 `PATH_PREFIX`、日志 scope、路由与数据形状按真实接口调整。
4. 业务模块放 `lib/`，`process.env` 只出现在 `lib/config.ts`。
5. 函数 `README.md` 写清接口、配置、限制与调用示例。

**AI 构建验收清单**（任一项失败先修复再部署）：

1. 五件套齐全，目录名、`package.json#name`、`function.config.ts#name` 一致。
2. `process.env` 只在 `lib/config.ts`；新增读取项已登记到 `envKeys` / `optionalEnvKeys`。
3. 入口只做编排，业务在 `lib/`；无跨函数 import，无业务符号下沉到运行时包。
4. 所有响应经 V4 构造器；成功无 `code/message`，失败无 `result`，无扩展字段。
5. `createEnvelopeNormalizer` 的 `mapError` 为纯函数，未知异常走 `internalResponse`。
6. 函数 `README.md` 已写清接口、配置、限制与调用示例。
7. `typecheck` / `lint` / `test` / `check:standards` / `build` / `verify:bundle` 全部通过。

## 5. 框架能力

| 能力 | 说明 | 文档 |
|---|---|---|
| `cbf` CLI | 本地网关、调用、冒烟、构建、校验、部署、定时触发器同步（仅 V1/SCF）、AI 模型预检、PG 迁移校验、契约生成 | `packages/cli/README.md` |
| 运行时 | 入口编排、请求/响应归一、守卫管道、安全原语、实例缓存、分布式治理、定时事件归一与任务调度 | `packages/runtime/README.md` |
| 设备鉴权 | 配对码、会话签发与轮换、签名验签、动作/账号授权、失败锁定 | `packages/device-auth/README.md` |
| 微信公众号 | 能力白名单、HTTP 客户端、协议加解密、被动回复与关键字匹配 | `packages/wechat-mp/README.md` |
| 微信小程序 | 能力白名单、固定官方域名客户端、错误归一、access_token 分布式刷新、回调通用协议、开放接口业务方法 | `packages/wechat-mini/README.md` |
| 管理面 API | TCB 管理 API 签名调用、环境/套餐/资源点用量聚合、缓存与熔断降级 | `packages/admin-api/README.md` |
| AI 封装 | 官方 `app.ai()` 之上的文本/JSON/流式生成、主备模型回退、错误归一与模型可用性预检 | `packages/ai/README.md` |

完整命令清单、参数与退出码见 CLI 文档；各包 API 的参数、返回值与用途见对应包文档。运行时能力（入口工厂、路由、中间件、安全原语、缓存、限流、幂等、配额、熔断）的完整 API 见 `packages/runtime/README.md`。

## 6. 配置与密钥

唯一来源 `.env`（不入库），键清单见 `.env.example`；构建期展开注入产物，不提供 `--token` / `--apikey` 参数，凭据只从环境变量读取。注入黑名单：`NODE_OPTIONS`、`NODE_PATH`、`PATH`、`CBF_ROOT`。`prepare-env.mjs` 首次 build/deploy 时从 `.env.example` 生成 `.env`，自动生成 `CLOUDBASE_MASTER_KEY` / `CLOUDBASE_MASTER_KEY_NEXT`，补齐新增键，已有值不覆盖。

| 变量 | 必填 | 说明 |
|---|---|---|
| `CLOUDBASE_ENV_ID` | 是 | 环境 ID，构建期展开进函数环境变量；运维脚本手工设置 |
| `CLOUDBASE_REGION` | 是 | 地域；Web 函数长驻、SDK 无法从事件推断，必须显式注入（SCF 保留 `TENCENTCLOUD_*` 前缀，故用此名） |
| `CLOUDBASE_APIKEY` | 是 | 服务端 API Key，注入后作 SDK `accessKey`；平台不注入临时凭据，数据库访问全靠它 |
| `CLOUDBASE_MASTER_KEY` | 是 | 32 字节 base64（`openssl rand -base64 32`） |
| `CLOUDBASE_MASTER_KEY_NEXT` | 否 | 轮换槽，解密按「当前 → 下一个」尝试 |
| `CLOUDBASE_SECRET_ID` / `SECRET_KEY` / `SECRET_TOKEN` | 否 | 管理面 API 凭据，供 `cbf ai check` 与运维脚本；留空时 AI 预检按配置错误退出 |
| `CLOUDBASE_OPS_MODE` | 否 | 仅管理端脚本，置 1 才读 `TENCENTCLOUD_SECRETID/SECRETKEY` 环境外直连数据库 |
| `CLOUDBASE_TEST_ENV_ID` | 否 | 集成测试独立环境，未设置全部跳过 |
| `CLOUDBASE_GATEWAY_BASE` | 否 | `cbf smoke --device` 的网关基址，CLI 本地用、不注入运行时，可用 `--base` 临时指定 |
| `WECHAT_MASTER_KEY` / `WECHAT_ADMIN_KEY` | wechat 必填 | 加密账号凭据 / 管理面 Bearer，缺失即中止构建 |
| `WECHAT_MASTER_KEY_NEXT` / `WECHAT_ADMIN_KEY_NEXT` | 否 | wechat 轮换槽 |

按函数裁剪：`health` 只注入主密钥与轮换值，签名窗口固定取代码默认值 300 秒；`cloudbase` 注入地域、环境 ID、API Key、主密钥；`wechat` 额外注入微信两密钥。管理 API 临时凭据由宿主经 CLI 登录态现取现传，不写入函数配置。白名单在各函数 `function.config.ts` 的 `envKeys`，新增读取项必须显式登记，否则构建失败。

## 7. 消费端接入

通过 pnpm workspace 以 `workspace:*` 引用框架包，云函数源码不复制到消费端。消费端根 `package.json`：

```json
{
    "dependencies": { "cloudfunctionone": "workspace:*" },
    "scripts": {
        "cloudbase:sync": "pnpm exec cbf sync --list",
        "cloudbase:build": "pnpm exec cbf build",
        "cloudbase:check": "pnpm exec cbf check",
        "cloudbase:deploy": "pnpm exec cbf deploy"
    }
}
```

| 脚本 | 作用 |
|---|---|
| `cloudbase:sync` | 只读列出框架自带函数及策略，不复制文件 |
| `cloudbase:build` | 读取 `CLOUDBASE_FUNCTIONS` 白名单，`health` 始终构建；合并消费端 `cloudfunctions/`（为空忽略，同名中止） |
| `cloudbase:check` | 规范门禁，不写产物，失败非零退出 |
| `cloudbase:deploy` | 先 build 再逐函数部署，需 `tcb login` |

典型顺序：`sync` → 在 `.env` 配 `CLOUDBASE_FUNCTIONS` → `build` → `check` → `deploy`。消费端目录：`.env` + `cloudfunctions/`（自建函数，为空忽略）+ `.cloudbase/`（产物，含 `cloudbaserc.json` 与 `<函数名>/`）。

默认函数策略：`health` required（始终构建）；`cloudbase` optional（设备鉴权 + 配对码 + 云开发信息）；`wechat` optional（公众号中转：多账号凭证、服务端 API 代理、消息与事件回调）。`CLOUDBASE_FUNCTIONS=cloudbase,wechat`，留空时只构建 `health`，不隐式全选。

## 8. 构建产物与依赖承载

产物 `.cloudbase/<函数名>/`：`index.js`、`package.json`、`cloudbaserc.json` + 必要 `node_modules/`（仅外部依赖函数）。

- esbuild `minify: true` + `keepNames: true`（保留函数与类名便于云端排障）；gzip 仅报告体积，不生成 `.js.gz`；线上需可读堆栈可临时关 `minify` 重建部署。
- `@cloudbase/js-sdk` 不能内联（Node 入口动态加载依赖 `import.meta.url`），Node 22+ 不支持云端安装依赖；根 `package.json#dependencies` 是唯一运行时依赖源。
- 按 `require` 闭包把外部依赖复制到产物 `node_modules/`；`pg` 等非 external 包内联进 `index.js`；类型包与 Node 内置模块不复制，同名依赖解析冲突直接失败。
- 复制时剔除 `*.d.ts` / `*.md` / `*.txt` / `*.map` 与 `test/` / `tests/` / `__tests__/` / `examples/` / `docs/`，但不删除任何依赖包。
- `cloudbaserc.json` 由构建脚本生成；根配置只含函数清单与固定 `handler`，环境变量只写入函数级配置，残留 `{{env.*}}` 会构建失败；`cloudfunctions/*/src` 不进入部署包；构建期把 `.env` 展开后注入产物 banner，根配置生成在 `.cloudbase/` 下（不入库）。

## 9. 部署

### 9.1 批量部署与自检

`tcb login` → `pnpm run deploy`（prepare-env → build → 自检 → 逐函数部署）。部署脚本先执行 `scripts/build/verify-bundle.mjs`：结构、依赖声明、配置展开、外部依赖随包携带、临时目录加载产物导出 `main`；任一项失败即中止，不上传任何函数。可单独运行：

```bash
node scripts/build/verify-bundle.mjs                      # 严格：envId 必须已配置
node scripts/build/verify-bundle.mjs --allow-empty-env-id # 本地无 envId，只校验产物本身
```

自检通过后逐个进入 `.cloudbase/<函数名>/` 执行 `fn deploy <函数名> --dir . --force --install-dependency false --yes`；串行避免同名函数并发覆盖，任一失败整体非零退出。地域与登录凭证由 `tcb env use` / `tcb login` 管理，不写入仓库配置。

### 9.2 云函数配置

| 项 | 值 |
|---|---|
| 名称 | `cloudbase` / `health` / `wechat` |
| 地域 | 华东（上海，`ap-shanghai`） |
| 运行时 | Node.js 24.11（CJS 加载） |
| 内存 / 超时 | 1024 MB / 60 s |
| 最小实例数 | 建议先设 0，观察一周冷启动频率后再定 |

### 9.3 运行形态与 HTTP 访问

形态由 `function.config.ts#triggers` 决定：声明 http → 构建期生成 `server.js` + `scf_bootstrap`（Web 函数，可 URL 直连）；否则 Event 形态（`tcb fn invoke` / SDK `callFunction`）。两者共用业务代码，差异只在入口。

| 函数 | 形态 | 入口 | 说明 |
|---|---|---|---|
| `health` | HTTP | `server.js` + `scf_bootstrap` | 无数据库依赖，经 `https://<env>.service.tcloudbase.com/health` 直连，实测 200 |
| `cloudbase` | HTTP | 同上 | 经 `/cloudbase` 承载设备鉴权、用量查询、平台治理（配对码签发、集合初始化） |
| `wechat` | HTTP | 同上 | 经 `/wechat` 承载管理、代理、回调：`/wechat/admin/*`、`/wechat/api/*`、`/wechat/callback/*` |

`--httpFn` 只在首次创建时传（形态创建后锁定），`--path` 只在路由未占用时传，两者独立判定：函数被删但路由残留时不会因重复建路径失败。首次由 `--httpFn` 建的路由可能被建成 `SCF` 类型，部署脚本每次部署后校验 Web 路由为 `WEB_SCF + enablePathTransmission` 且上游指向同名函数，缺失补建、漂移校正，无需手工 `routes edit`；路由版本接受 `$LATEST` 或平台默认 `$DEFAULT`，单版本函数两者等价。

### 9.4 定时触发器（仅云函数 V1 / SCF 后端）

Event 函数可声明：

```ts
triggers: [{ type: 'timer', name: 'jobs-every-minute', schedule: '0 */1 * * * * *' }]
```

- `name`：1–60 位字母/数字/下划线/连字符，同一函数内唯一；`schedule`：平台 7 段 cron，非空且 ≤128 字符；http 函数不支持 timer，构建期拒绝。
- 构建时以 `{ name, type: 'timer', config: schedule }` 写入根 `.cloudbase/cloudbaserc.json` 的 `functions[].triggers`，函数级 cloudbaserc 不写。
- 部署脚本对每个成功的 Event 函数同步触发器：`fn detail --json` 静默查询（详情含环境变量，输出不回显/不落日志）→ 对比（一致保留、多余或 cron 变更删除、缺失创建）→ 只管理 `Type=timer`；平台无更新 API，cron 变更先删后建，删除失败跳过同名创建；同步失败计入结果但不中断其余函数。`--dry-run` 只打印期望与命令模板，不查询云端。
- **V2（`Functions.Backend=cbf`）不支持定时触发器**：`tcb fn trigger create` 报「未找到指定的函数」，`cbf deploy` 在同步阶段失败。替代：① PostgreSQL 用 `pg_cron + tencentdb_scf`（通过 SQL 向网关 `/v1/functions/<函数名>` POST，自动注入 `Authorization: Bearer <API Key>`，仅允许 CloudBase 网关域名；调度函数构造与 `normalizeTimerEvent` 对齐的 Timer 事件 body，复用 `scheduler.ts` 的窗口调度、任务锁与幂等；5 字段 cron 或 `N seconds/minutes/hours/days` 间隔语法，6 字段不触发）；② 云开发工作流（上海地域，最小间隔 15 分钟，通过「调用云开发资源」节点调云函数）；③ 云托管或外部定时器（`POST https://<envId>.api.tcloudbasegateway.com/v1/functions/<函数名>`，`Authorization: Bearer <API Key>`）。共享型 PG（`TenantType=SHARED`）无法安装或预加载 `pg_cron`（SQLSTATE 42501），此时仅能用 `tencentdb_scf` 做按需或外部定时调用；边界与实测结论详见 [`docs/使用文档.md`](./docs/使用文档.md)。

### 9.5 网关路由管理

路由挂在**通配域名 `*`** 下，而非默认域名 `<envId>-<appid>.<region>.app.tcloudbase.com`，增删改都以 `*` 为 domain：

```bash
tcb routes list -e <envId>
tcb routes delete '*' -e <envId> -p /cloudbase
tcb routes add -e <envId> -d '{"domain":"*","routes":[{"path":"/cloudbase","upstreamResourceType":"WEB_SCF","upstreamResourceName":"cloudbase","upstreamResourceVersion":"$LATEST","enablePathTransmission":true}]}'
tcb routes edit -e <envId> -d '{"domain":"*","routes":[{"path":"/cloudbase","enable":false}]}'
```

把默认域名当 domain 会报误导性「地域校验失败」（3.9.5），用 `*` 即可。三条 Web 路由 `/health`、`/cloudbase`、`/wechat` 均为 `WEB_SCF + $LATEST + enablePathTransmission`，由部署脚本每次校验并自动校正。路由变更后若仍返回旧状态（如 `GATEWAY_ROUTE_DISABLED`），是默认域名走 CDN（`AccessType: CDN`）边缘缓存未过期，等待或刷新 CDN。

## 10. 集合与索引

设备鉴权集合由 cloudbase 函数管理，统一放 `SHARED_COLLECTIONS`（`cb_*`）；集合未创建时首次访问自动创建，无需预建。权限一律「仅管理端可读写」，禁止客户端 SDK 直连。定义位置：`packages/runtime/src/shared/collections.ts`（共用）、`cloudfunctions/cloudbase/lib/constants.ts`（cloudbase 专属）。

| 集合 | 归属 | 主键 / 索引 / TTL |
|---|---|---|
| `cb_clients` | 共用 | `_id` = clientId；组合 `group + status` |
| `cb_pairings` | 共用 | `_id` = sha256(code)；TTL `expireAt` |
| `cb_sessions` | 共用 | `_id` = sha256(sessionToken)；TTL `expireAt`；唯一 `refreshHash`；组合 `clientId + status` |
| `cb_nonces` | 共用 | 主键；TTL `expireAt` |
| `cb_accounts` | cloudbase | `_id` = 别名；唯一 `appid` |
| `cb_request_logs` | cloudbase | 主键 = requestId；TTL 30 天；组合 `clientId + createdAt`；`eventType` |
| `cb_access_rules` | cloudbase | 配置单 `_id = access-control-config`；规则项 `_id = access-rule-<sha256(value)>`、`kind = rule`、按 `priority` 升序；ID 不含冒号（CloudBase 约束） |
| `cb_usage` | cloudbase | `_id = current`；仅管理端读写；15 分钟用量快照 |
| `cb_meta` | cloudbase | `_id = cloudbase-platform`；平台元数据 |
| `cb_quotas` | cloudbase | 设备日配额，带 `expireAt` |
| `cb_rate_limits` | cloudbase | 跨实例固定窗口限流，带 `expireAt` |
| `cb_lockouts` | cloudbase | 签名失败锁定，带 `expireAt` |
| `cb_circuits` | cloudbase | 云开发信息熔断状态 |

| 集合 | 归属 | 主键 / 索引 / TTL |
|---|---|---|
| `wx_accounts` | wechat | `_id` = 账号别名；唯一 `appid`；`status` |
| `wx_tokens` | wechat | `{appid}_{access_token\|jsapi_ticket}`；`expiresAt` |
| `wx_replies` | wechat | `{alias}_reply_{随机}`；组合 `account + enabled + priority` |
| `wx_events` | wechat | `msg_{MsgId}` 或派生摘要；TTL 30 天（`expireAt` 条件删除） |
| `wx_audit_logs` | wechat | 主键 = requestId；TTL 30 天 |
| `wx_users` | wechat | `{appid}_{openid}`；组合 `appid + lastMsgAt` |
| `wx_meta` | wechat | `wechat-platform`；平台元数据 |

审计、事件与治理集合按 `expireAt` 条件删除治理，不依赖平台 TTL。新环境首次启用需 `POST /cloudbase` 的 `action=platform.init` 建齐集合并写入元数据（幂等）。旧设备需执行一次 `CLOUDBASE_OPS_MODE=1 pnpm exec tsx scripts/ops/backfill-device-actions.ts` 追加 `cloudbase.*` 动作权限，否则无法读取云开发信息。

### 10.1 来源准入管理

入口守卫从 `cb_access_rules` 读取来源规则，在网关之后、鉴权之前判定放行；CloudBase 网关 OPA 策略无法读取 NoSQL，封禁决策落在函数入口。规则变更由实例内 60 秒 TTL 缓存承载，管理端写入主动失效缓存，跨实例最迟一个 TTL 生效；规则读取失败一律放行，避免数据库抖动致全站不可用。管理接口复用 `/cloudbase`，以 `CLOUDBASE_APIKEY` 为 `credential`（与配对码签发同源），HTTP 形态只接受 POST，`value` 须为规范化 IP 或 IPv4 CIDR：

| action | 字段 | 作用 |
|---|---|---|
| `accessControl.config` | `enabled`、`mode`（`whitelist` / `blacklist`） | 切换准入开关与模式 |
| `accessRule.set` | `value`、`priority`、`enabled` | 新增或更新规则 |
| `accessRule.remove` | `value` | 删除规则 |
| `accessRule.list` | — | 回显配置与全部规则 |

白名单只放行命中规则来源，黑名单只拒绝命中规则来源；来源 IP 缺失不拦截，由后续鉴权与限流守卫处理。规则只支持精确 IP 与 IPv4 CIDR，IPv6 仅精确地址。请求日志落 `cb_request_logs`，字段固定为 requestId / status / ok / durationMs / errorCode / clientIp / clientId / action / method / path / bodyBytes，TTL 30 天；配对码签发与平台初始化不写日志。云端地域封禁如需启用，须在 CDN 控制台「区域访问控制」按白名单勾选中国大陆与港澳台，与入口守卫独立生效。

## 11. 运维命令

管理端脚本以服务端密据直连数据库，只在运维本机运行，需先在环境外设置 `CLOUDBASE_ENV_ID`、`CLOUDBASE_MASTER_KEY`、`CLOUDBASE_OPS_MODE=1`、`TENCENTCLOUD_SECRETID`、`TENCENTCLOUD_SECRETKEY`：

| 脚本 | 用途 |
|---|---|
| `scripts/ops/issue-pairing-code.ts` | 生成一次性配对码（只显示一次） |
| `scripts/ops/revoke-device.ts` | 停用设备并吊销其全部会话 |
| `scripts/ops/backfill-device-actions.ts` | 为已配对设备追加 `cloudbase.*` 动作权限 |

## 12. 测试与门禁

门禁当前只在本地执行（仓库尚未接入 CI）；`cloudfunctions/**`、`packages/**` 或 `__tests__/**` 有变更时须依次运行第 3 节命令，只做只读校验、不部署。`check:standards` 共 11 项：目录结构、配置收口、包络构造、共享层边界、运行时纯净、契约一致、目录命名、函数间隔离、清单有效性、脚本入口、CLI 边界。「清单有效性」要求 `package.json` 可被严格 `JSON.parse`（无 UTF-8 BOM）、可部署目录 `name` 与目录名一致、`main` 若声明指向真实文件。「`process.env` 只能出现在 `lib/config.ts`」另由 ESLint `no-restricted-syntax` 双重拦截（编辑器与 CI，`cloudfunctions/**` 与 `packages/runtime/src/middleware/**` 生效，`scripts/` 运维脚本为既定例外）。

`pnpm run test:coverage` 依次跑 unit（`vitest.config.mts` + SDK 桩）与 integration（`vitest.integration.config.mts` + 真实 SDK）两份 v8 覆盖率，由 `scripts/gate/merge-coverage.mjs` 按键合并后统一判定：共享层（`packages/runtime/src` 与 `packages/device-auth/src`）行 ≥32%、分支 ≥26%（基于 2026-12-04 unit 实测 33.45% / 27.27% 留波动余量）；集成部分需 `CLOUDBASE_TEST_ENV_ID` 与管理员凭据，未配置时报告为空、合并结果等同 unit。

**只能人工确认**：续期是否无感、网关能力四项实测、设备绑定 UI 交互——按约定由用户手工验证，不通过截图代验。

## 13. 已知限制

- 运行时通用中间件（令牌桶、窗口计数、失败计数、TTL 缓存）状态仅在实例内存，多实例全局上限约「实例数 × 单实例阈值」；严格全局一致用分布式治理。`cloudbase` 已把设备级 QPS、失败锁定、日配额、熔断落库（`cb_rate_limits` / `cb_lockouts` / `cb_quotas` / `cb_circuits`），跨实例一致。
- 平台不向函数注入临时凭据（Event/Web 均如此，实测 `TENCENTCLOUD_SECRETID/SECRETKEY/SESSIONTOKEN` 均不存在）；数据库访问必须依赖 `CLOUDBASE_APIKEY`，该密钥需人工创建与定期轮换。
- 函数类型创建后锁定，Event ↔ HTTP 只能删除重建；首次由 `--httpFn` 建的路由可能被建成 `SCF` 类型，部署脚本每次部署后校验并校正为 `WEB_SCF + enablePathTransmission`（见第 9 节）。

## 14. 文档索引

| 文档 | 内容 |
|---|---|
| `README.md` | 完整说明 |
| `CHANGELOG.md` | 架构决策、行为变更与历史版本 |
| `cloudfunctions/cloudbase/README.md` | 设备鉴权、配对码、云开发信息与平台治理 API |
| `cloudfunctions/health/README.md` | 健康检查 API、配置探针与错误响应 |
| `cloudfunctions/wechat/README.md` | 公众号管理、代理、回调与设备会话代理 API |
| `packages/cli/README.md` | `cbf` 命令、参数、退出码与本地开发流程 |
| `packages/runtime/README.md` | 入口工厂、路由、守卫、治理与调度 API |
| `packages/runtime/src/middleware/README.md` | 请求/响应中间件、安全头、IP、JSON 与错误归一约定 |
| `packages/device-auth/README.md` | 配对、会话、验签、授权与失败锁定 API |
| `packages/wechat-mp/README.md` | 公众号能力白名单、HTTP 客户端、协议与被动回复 API |
| `packages/wechat-mini/README.md` | 小程序接口能力、固定域名客户端与 access_token 管理 |
| `packages/admin-api/README.md` | CloudBase 管理 API 调用与用量聚合 |
| `packages/ai/README.md` | AI 文本/JSON/流式生成、回退与模型预检 |
| `docs/middleware-security.md` | 中间件安全设计、职责边界与自检项 |
| `docs/wechat-gateway.md` | 微信公众号网关实现、API 与安全边界 |
