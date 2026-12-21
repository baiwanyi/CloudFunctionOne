# CloudFunctionOne

腾讯云开发云函数框架：把中间件接线、事件适配、V4 四字段响应包络、错误归一、打包、产物自检与部署收敛为 `cbf` 命令链。开发者主要维护 `cloudfunctions/` 下的函数目录与配置，框架自带函数随包分发、不再复制。

## 目录

```
cloudfunctionone/
├── packages/
│   ├── runtime/src/       # 零依赖运行时（编排层 + 中间件 + 定时调度 + 跨函数契约），构建时内联
│   ├── device-auth/src/   # 设备鉴权域（配对、会话、验签、授权）
│   ├── wechat-mp/src/     # 微信公众号协议与接口能力
│   ├── wechat-mini/src/   # 微信小程序接口能力与 access_token 管理
│   ├── admin-api/src/     # CloudBase 管理 API 调用与云开发用量聚合
│   ├── ai/src/            # AI 封装（文本/JSON/流式、主备回退、错误归一、模型预检）
│   └── cli/               # cbf 命令行
├── cloudfunctions/        # 框架自带函数：health（必选）、cloudbase（可选）、wechat（可选）
├── scripts/               # 构建、部署、门禁、运维脚本
├── types/                 # 端点契约（由 cbf types 生成）
├── docs/                  # 安全与方案文档
└── __tests__/             # 单元 / 集成测试、桩与测试向量
```

## 前置条件

- Node.js **24.11**（云函数运行时；本地跑集成测试也需 24.x）
- pnpm 11+

## 快速开始

```bash
pnpm install                    # 根目录唯一一次安装
pnpm run prepare:env            # 可选：单独初始化 .env（build / deploy 会自动调用）
pnpm run typecheck
pnpm run lint
pnpm run test
pnpm run test:integration       # 需 CLOUDBASE_TEST_ENV_ID
pnpm run check:standards
pnpm run build
pnpm run verify:bundle
pnpm run cbf smoke --only health  # 本地冒烟，无需部署
pnpm run deploy                   # 需先 tcb login
```

> pnpm 12 首次安装可能提示 `ERR_PNPM_IGNORED_BUILDS`（esbuild 的 postinstall 被拦）。`pnpm-workspace.yaml` 已同时声明 `allowBuilds`（pnpm 11）与 `onlyBuiltDependencies`（pnpm 12）；若仍报错，执行一次 `pnpm approve-builds` 选择 esbuild 即可。

---

## 一、建立一个云函数

本章是给 AI 与开发者直接执行的新函数构建指南。新增函数只在 `cloudfunctions/<函数名>/` 落代码；以 `cloudfunctions/health/` 为最小参考，框架通用能力在 `packages/runtime/src/shared`。不要改动框架脚本、运行时包或已有函数来承载新业务。

每个函数目录是「配置 + 入口 + 依赖 + 类型配置 + 说明」五件套。以 `health` 为例：

```
cloudfunctions/health/
├── function.config.ts   # 唯一部署配置源
├── index.ts             # 事件入口，导出 main
├── lib/                 # 函数私有逻辑（含唯一环境读取口 config.ts）
├── package.json
├── tsconfig.json
└── README.md
```

### 1. 手工创建函数目录

以现有 `cloudfunctions/health/` 为最小参考，新建同结构的五件套：

```bash
cp -R cloudfunctions/health cloudfunctions/myfn
```

随后必须逐项改写：

1. `package.json#name` 与目录名一致；`main` 保持 `index.ts`，不指向 `dist/`。
2. `function.config.ts` 的 `name`、`triggers[].path`、`envKeys` / `optionalEnvKeys` 按真实函数调整。
3. `index.ts` 的 `PATH_PREFIX`、日志 scope、路由与数据形状按真实接口调整。
4. 业务模块放 `lib/`，`process.env` 只出现在 `lib/config.ts`。
5. 函数 `README.md` 写清接口、配置、限制与调用示例。

### 2. 编写 `function.config.ts`

部署参数与环境变量声明都在这里，名称必须与目录名一致：

```ts
import { defineFunctionConfig } from '../../packages/cli/src/config'

export default defineFunctionConfig({
    name: 'health',
    timeout: 60,
    memorySize: 1024,
    runtime: 'Nodejs24.11',
    triggers: [{ type: 'http', path: '/health' }],
    envKeys: [],                                  // 必填变量
    optionalEnvKeys: ['CLOUDBASE_MASTER_KEY'],     // 可缺省变量
    sync: 'required',
})
```

声明 http 触发即成为 Web 函数，构建期自动生成 `server.js` 与 `scf_bootstrap`，无需手写入口文件。`sync` 决定消费端选择策略：`required` 始终构建，`optional` 需列入 `CLOUDBASE_FUNCTIONS`。

配置硬约束：

- `name` 必须与目录名、`package.json#name` 一致，且为小写字母开头的 kebab-case。
- 需要 URL 直连时声明 http 触发，path 用 `/<函数名>`；纯 `tcb fn invoke` / `callFunction` 调用则不声明 http 触发。
- `envKeys` / `optionalEnvKeys` 必须列出函数实际读取的全部环境变量；新增读取项必须同步登记，否则构建失败。
- `sync: 'required'` 始终构建，`sync: 'optional'` 需消费端在 `CLOUDBASE_FUNCTIONS` 中显式启用。

配置字段与规则见 [`packages/cli/src/config.ts`](packages/cli/src/config.ts)。

### 3. 编写入口 `index.ts`

用运行时包提供的 `defineFunction` 声明路由，业务只负责 handler、作用域、错误归一与完成日志；事件解析、守卫链、响应渲染与 V4 四字段包络（`code/message/result/requestId`）由框架统一处理：

```ts
import { defineFunction } from '../../packages/runtime/src/core'
import { createBaseScope, type DispatchResult } from '../../packages/runtime/src/middleware'

export const main = defineFunction<Scope, Payload>({
    createScope: createBaseScope,
    normalizeError: myNormalizer,
    routes: [
        {
            method: 'GET',
            path: '/health',
            handler: (ctx): DispatchResult<Payload> => buildOk(ctx.scope),
        },
    ],
    onMiss: (ctx, miss) => buildMiss(ctx.scope, miss.status, miss.allowed),
    onCompleted: ({ scope, result, method, path }) => logRequest({ scope, result, method, path }),
})
```

真实实现参考 [`cloudfunctions/health/index.ts`](cloudfunctions/health/index.ts)（最简单的单路由函数）与 [`cloudfunctions/cloudbase/index.ts`](cloudfunctions/cloudbase/index.ts)（多路由 + 设备鉴权完整示例）。

### 4. 遵守三层边界与命名

- 入口层 `index.ts`：只做作用域装配、守卫、路由分发、错误归一与完成日志；不要在入口拼接 SQL、调用外部 API 或逐行处理业务规则。
- 业务层 `lib/`：放配置、存储、领域规则与 DTO；`process.env` 只允许出现在 `lib/config.ts`，入口和其它模块只消费解析后的配置对象。
- 共享层：通用能力上收 `packages/runtime/src/shared`；云函数之间禁止相互 import，业务符号不得下沉到运行时包。
- 命名：目录名、`package.json#name`、`function.config.ts#name` 三者一致；函数名与 http path 用 `/<函数名>`，函数名用 kebab-case。
- 类型配置：根 `tsconfig.json` 已 include `cloudfunctions/**/*.ts`，脚手架生成的 `tsconfig.json` 与其它函数同口径，不要单独调整 `rootDir` / `extends`。

### 5. 统一契约、错误与日志

- 所有分支经 `okResponse` / `failResponse` / `internalResponse` 构造 V4 四字段包络：成功为 `requestId + result`，失败为 `code + message + requestId`；`result` 直接承载业务数据，不返回 `result.result`，也不返回 `ok/action/meta/errcode/retryable/retryAfterSeconds`。
- 错误归一用 `createEnvelopeNormalizer`；`mapError` 只做纯映射，不做 I/O；未知异常统一走 `internalResponse`，路由未命中为 404/405，不泄漏堆栈、上游英文 errmsg、密钥与环境 ID。
- 完成日志用 `createConsoleRequestLogger('<scope>')`，在 `onCompleted` 输出 `requestId/status/ok/durationMs/errorCode`；需要落库审计时由业务函数写集合，框架只负责结构化日志。
- 运行时能力（入口工厂、路由、中间件、安全原语、缓存、限流、幂等、配额、熔断）的完整 API 见 [`packages/runtime/README.md`](packages/runtime/README.md)。

### 6. 本地开发与验证

```bash
pnpm run cbf dev --only health --port 3000 -w   # 多函数网关，热重载
pnpm run cbf invoke health --event '{"httpMethod":"GET","path":"/health"}'
pnpm run cbf smoke --only health                # 进程内冒烟，检查安全头与包络
```

`dev` 按 `function.config.ts` 的 http 触发转发；端口占用自动顺延。`invoke` 直接调用 Event 形态函数。`smoke` 只把 5xx、缺安全头、四字段包络缺失判为失败。三者都不需要网络与登录，但会注入 `.env`。

### 7. 构建与部署

```bash
pnpm run build                    # 构建全部函数产物
pnpm run verify:bundle            # 产物结构、依赖、可加载性自检
pnpm run check:standards          # 规范门禁
pnpm run deploy                   # 需先 tcb login
pnpm run cbf deploy --dry-run     # 仅预览，不构建不上传
```

产物写入 `.cloudbase/<函数名>/`，包含 `index.js`、`package.json`、`cloudbaserc.json`。构建期把 `.env` 展开后注入产物 banner；根配置生成在 `.cloudbase/` 下，不入库。完整部署流程见第六节。

### 8. AI 构建验收清单

完成新函数后按顺序自检，任一项失败先修复再部署：

1. 五件套齐全，目录名、`package.json#name`、`function.config.ts#name` 一致。
2. `process.env` 只在 `lib/config.ts` 出现；新增读取项已登记到 `envKeys` / `optionalEnvKeys`。
3. 入口只做编排，业务在 `lib/`；无跨函数 import，无业务符号下沉到运行时包。
4. 所有响应经 V4 构造器；成功无 `code/message`，失败无 `result`，无扩展字段。
5. `createEnvelopeNormalizer` 的 `mapError` 为纯函数，未知异常走 `internalResponse`。
6. 函数 `README.md` 已写清接口、配置、限制与调用示例。
7. `pnpm run typecheck`、`pnpm run lint`、`pnpm run test`、`pnpm run check:standards`、`pnpm run build`、`pnpm run verify:bundle` 全部通过。

---

## 二、框架能力

| 能力 | 说明 | 文档 |
|---|---|---|
| `cbf` CLI | 本地网关、调用、冒烟、构建、校验、部署、定时触发器同步（仅云函数 V1/SCF 后端）、AI 模型预检、PG 迁移校验、契约生成 | [`packages/cli/README.md`](packages/cli/README.md) |
| 运行时 | 入口编排、请求/响应归一、守卫管道、安全原语、实例缓存、分布式治理、定时事件归一与任务调度 | [`packages/runtime/README.md`](packages/runtime/README.md) |
| 设备鉴权 | 配对码、会话签发与轮换、签名验签、动作/账号授权、失败锁定 | [`packages/device-auth/README.md`](packages/device-auth/README.md) |
| 微信公众号 | 能力白名单、HTTP 客户端、协议加解密、被动回复与关键字匹配 | [`packages/wechat-mp/README.md`](packages/wechat-mp/README.md) |
| 微信小程序 | 能力白名单、固定官方域名客户端、错误归一、access_token 分布式刷新、回调通用协议、开放接口业务方法 | [`packages/wechat-mini/README.md`](packages/wechat-mini/README.md) |
| 管理面 API | TCB 管理 API 签名调用、环境/套餐/资源点用量聚合、缓存与熔断降级 | [`packages/admin-api/README.md`](packages/admin-api/README.md) |
| AI 封装 | 官方 `app.ai()` 之上的文本/JSON/流式生成、主备模型回退、错误归一与模型可用性预检 | [`packages/ai/README.md`](packages/ai/README.md) |

完整命令清单、参数与退出码见 CLI 文档；各包 API 的参数、返回值与用途见对应包文档。

---

## 三、配置与密钥

- 唯一配置来源：`.env`（不入库），键清单见 [`.env.example`](.env.example)。
- 构建期展开 `.env` 注入产物；不提供任何 `--token` / `--apikey` 命令行参数，凭据只从环境变量读取。
- `.env` 注入黑名单：`NODE_OPTIONS`、`NODE_PATH`、`PATH`、`CBF_ROOT`。
- `smoke --device` 需要 `CLOUDBASE_APIKEY` 与 `CLOUDBASE_GATEWAY_BASE`。
- `prepare-env.mjs` 首次运行 `build` / `deploy` 时从 `.env.example` 生成 `.env`，自动生成 `CLOUDBASE_MASTER_KEY` / `CLOUDBASE_MASTER_KEY_NEXT`，补齐新增键；已有值绝不覆盖。

| 变量 | 必填 | 默认 | 说明 |
|------|------|------|------|
| `CLOUDBASE_ENV_ID` | 是 | — | 环境 ID；构建期展开进函数环境变量，运维脚本手工设置 |
| `CLOUDBASE_REGION` | 是 | — | 地域；Web 函数是长驻进程，SDK 无法从事件推断，必须显式注入（SCF 保留 `TENCENTCLOUD_*` 前缀，故不用该名） |
| `CLOUDBASE_APIKEY` | 是 | — | 服务端 API Key，注入后作为 SDK 的 `accessKey`；平台不向函数注入临时凭据，数据库访问全靠它 |
| `CLOUDBASE_MASTER_KEY` | 是 | — | 32 字节 base64（`openssl rand -base64 32`） |
| `CLOUDBASE_MASTER_KEY_NEXT` | 否 | — | 轮换期的新密钥，解密时按「当前 → 下一个」顺序尝试 |
| `CLOUDBASE_SECRET_ID` / `CLOUDBASE_SECRET_KEY` / `CLOUDBASE_SECRET_TOKEN` | 否 | — | 管理面 API 凭据，供 `cbf ai check` 与运维脚本调用 TCB 管理面；留空时 AI 预检按配置错误退出 |
| `CLOUDBASE_OPS_MODE` | 否 | false | **仅管理端脚本**：置 1 时才读取 `TENCENTCLOUD_SECRETID/SECRETKEY` 以在环境外直连数据库 |
| `CLOUDBASE_TEST_ENV_ID` | 否 | — | 集成测试专用独立环境；未设置时集成测试全部跳过 |
| `CLOUDBASE_GATEWAY_BASE` | 否 | — | 线上设备链路冒烟（`cbf smoke --device`）的网关基址，CLI 本地用，不注入运行时；可用 `--base` 临时指定 |

按函数裁剪：`health` 只注入它实际读取的主密钥与其轮换值，签名窗口固定取代码默认值 300 秒；`cloudbase` 注入设备鉴权与云开发信息共用的地域、环境 ID、数据库 API Key 与主密钥；`wechat` 额外注入 `WECHAT_MASTER_KEY`（加密账号凭据）与 `WECHAT_ADMIN_KEY`（管理面 Bearer），两者都必填，缺失即中止构建；`WECHAT_MASTER_KEY_NEXT` / `WECHAT_ADMIN_KEY_NEXT` 为轮换槽，可选。管理 API 临时凭据由宿主经 CLI 登录态现取现传，不写入函数配置。白名单在各函数 `function.config.ts` 的 `envKeys`，新增函数或读取项必须显式登记，否则构建失败。

环境变量逐项说明与产物路径见 [`packages/cli/README.md`](packages/cli/README.md)。

---

## 四、消费端接入

通过 pnpm workspace 以 `workspace:*` 引用框架包，云函数源码不复制到消费端。在消费端根 `package.json` 转发脚本：

```json
{
    "dependencies": {
        "cloudfunctionone": "workspace:*"
    },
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
| `cloudbase:deploy` | 先 build 再逐函数部署（需 `tcb login`） |

典型顺序：`sync`（查可用函数）→ 在 `.env` 配置 `CLOUDBASE_FUNCTIONS` → `build` → `check` → `deploy`。

消费端目录：

```
consuming-app/
├── .env                       # 配置 + CLOUDBASE_FUNCTIONS 白名单
├── cloudfunctions/            # 消费端自建函数，为空则忽略
└── .cloudbase/                # 构建产物（不入库）
    ├── cloudbaserc.json
    └── <函数名>/
```

### 默认函数与选择策略

| 函数 | 策略 | 说明 |
|---|---|---|
| `health` | required | 健康检查，始终构建 |
| `cloudbase` | optional | 设备鉴权 + 配对码 + 云开发信息，需列入 `CLOUDBASE_FUNCTIONS` |
| `wechat` | optional | 微信公众号中转：多账号凭证、服务端 API 代理、消息与事件回调，需列入 `CLOUDBASE_FUNCTIONS` |

```env
CLOUDBASE_FUNCTIONS=cloudbase,wechat
```

留空时只构建 `health`，不会隐式全选。`pnpm run cbf sync --list` 可查看框架自带函数。

---

## 五、构建产物与依赖承载

产物写入 `.cloudbase/<函数名>/`，包含 `index.js`、`package.json`、`cloudbaserc.json` 与必要的 `node_modules/`（仅外部依赖函数）。

- 构建使用 esbuild `minify: true` + `keepNames: true`，保留函数与类名以便云端排障；gzip 仅报告体积，不生成 `.js.gz`。线上需要可读堆栈时可临时关闭 `minify` 后重建部署。
- `@cloudbase/js-sdk` 不能内联（Node 入口动态加载依赖 `import.meta.url`），Node 22+ 也不支持云端安装依赖；根 `package.json` 的 `dependencies` 是唯一运行时依赖源。
- 构建期按 `require` 闭包把外部依赖复制到产物 `node_modules/`；`pg` 等非 external 包内联进 `index.js`。类型包与 Node 内置模块不复制，同名依赖解析冲突直接失败。
- 复制时剔除 `*.d.ts`、`*.md`、`*.txt`、`*.map` 与 `test/` / `tests/` / `__tests__/` / `examples/` / `docs/`，但不删除任何依赖包。
- `cloudbaserc.json` 由构建脚本自动生成；根配置只含函数清单与固定 `handler`，环境变量只写入函数级配置，残留 `{{env.*}}` 会构建失败；`cloudfunctions/*/src` 不进入部署包。

---

## 六、部署

### 批量部署

```bash
tcb login                         # 首次或凭证过期时
pnpm run deploy                   # prepare-env → build → 自检 → 逐函数部署
```

部署脚本先执行部署包自检（`scripts/build/verify-bundle.mjs`）：结构、依赖声明、配置展开、外部依赖随包携带、临时目录加载产物导出 `main`；任一项失败即中止，**不上传任何函数**。自检可单独运行，本地无 envId 时用 `--allow-empty-env-id` 只校验产物本身：

```bash
node scripts/build/verify-bundle.mjs                     # 严格：envId 必须已配置
node scripts/build/verify-bundle.mjs --allow-empty-env-id
```

自检通过后逐个进入 `.cloudbase/<函数名>/` 执行 `fn deploy <函数名> --dir . --force --install-dependency false --yes`；串行避免同名函数并发覆盖，任一函数失败整体退出码非 0。地域与登录凭证由 `tcb env use` / `tcb login` 管理，不写入本仓库配置文件。

### 云函数配置

| 项 | 值 |
|----|-----|
| 名称 | `cloudbase` / `health` / `wechat` |
| 地域 | 华东（上海，`ap-shanghai`） |
| 运行时 | Node.js 24.11（CJS 加载） |
| 内存 / 超时 | 1024 MB / 60 s |
| 最小实例数 | 建议先设 0，观察一周冷启动频率后再定 |

### 运行形态与 HTTP 访问

函数形态由 `function.config.ts` 的 `triggers` 决定：声明 http 触发 → 构建期生成 `server.js` 与 `scf_bootstrap`（HTTP/Web 函数，可 URL 直连）；否则为 Event 形态（`tcb fn invoke` 或 SDK `callFunction` 调用）。两种形态共用同一份业务代码，差异只在入口：

| 函数 | 形态 | 入口 | 说明 |
|------|------|------|------|
| `health` | HTTP（Web 函数） | `server.js` + `scf_bootstrap` | 无数据库依赖，经 `https://<env>.service.tcloudbase.com/health` 直连，已实测 `200` |
| `cloudbase` | HTTP（Web 函数） | `server.js` + `scf_bootstrap` | 经 `/cloudbase` 承载设备鉴权、用量查询与平台治理（配对码签发、集合初始化） |
| `wechat` | HTTP（Web 函数） | `server.js` + `scf_bootstrap` | 经 `/wechat` 承载公众号管理、代理与回调：`/wechat/admin/*`、`/wechat/api/*`、`/wechat/callback/*` |

`--httpFn` 只在函数首次创建时传（形态创建后锁定），`--path` 只在路由未占用时传，两者独立判定：函数被删但路由残留时不会因重复建路径而失败。函数类型创建后锁定，Event ↔ HTTP 只能删除重建。首次由 `--httpFn` 创建的路由可能被建成 `SCF` 类型，部署脚本在每次部署后校验 Web 路由为 `WEB_SCF + enablePathTransmission` 且上游指向同名函数，缺失则补建、类型漂移则校正，无需手工 `routes edit`；路由版本接受 `$LATEST` 或平台默认（`$DEFAULT`），单版本函数两者等价。

### 定时触发器（仅云函数 V1 / SCF 后端）

Event 函数可在 `function.config.ts` 的 `triggers` 中声明定时触发器：

```ts
triggers: [{ type: 'timer', name: 'jobs-every-minute', schedule: '0 */1 * * * * *' }]
```

- `name` 为平台触发器名称：1–60 位字母、数字、下划线或连字符，同一函数内唯一；`schedule` 为 cron 表达式（平台 7 段格式），非空且不超过 128 字符；http 函数不支持声明 timer，构建期直接拒绝。
- 构建时 timer 触发器以 `{ name, type: 'timer', config: schedule }` 写入根 `.cloudbase/cloudbaserc.json` 的 `functions[].triggers`，函数级 cloudbaserc 不写该字段。
- 部署脚本对每个成功的 Event 函数同步触发器：`fn detail --json` 静默查询现有触发器（详情含环境变量，输出不回显、不落日志）→ 与期望对比（一致保留、多余或 cron 变更删除、缺失创建）→ 只管理 `Type=timer`，不触碰其它类型；平台无更新 API，cron 变更先删后建，删除失败跳过同名创建；同步失败计入该函数结果但不中断其余函数。`--dry-run` 只打印期望与命令模板，不查询云端。

**云函数 V2（`Functions.Backend=cbf`）不支持定时触发器**：官方文档《[云函数 V2 说明](https://docs.cloudbase.net/cloud-function/v2)》将定时触发器列为暂不支持能力，真机 `tcb fn trigger create` 报「未找到指定的函数」、`cbf deploy` 在触发器同步阶段失败。CBF 环境改用以下调度方式：

- **PostgreSQL 环境：`pg_cron + tencentdb_scf`**（推荐）。`tencentdb_scf` 扩展通过 SQL 向云函数网关 `/v1/functions/<函数名>` 发起 POST（自动注入 `Authorization: Bearer <API Key>`，仅允许 CloudBase 网关域名），`pg_cron` 定时执行调度 SQL；调度函数可构造与 `normalizeTimerEvent` 对齐的 Timer 事件 body，复用运行时 `scheduler.ts` 的窗口调度、任务锁与幂等。真机已验证同步/异步调用与 `pg_cron` 每分钟/间隔语法调度均可用（端到端每 5 秒触发云函数并返回 200）；`pg_cron` 请使用 5 字段标准 cron 或 `N seconds/minutes/hours/days` 间隔语法，6 字段表达式不触发。
- **云开发工作流定时触发**：支持上海地域，最小间隔 15 分钟，通过「调用云开发资源」节点调用云函数；适合月结、每日清理等低频任务。
- **云托管或外部定时器**：调用云函数 HTTP API `POST https://<envId>.api.tcloudbasegateway.com/v1/functions/<函数名>`（`Authorization: Bearer <API Key>`）或在常驻容器内调度；适合不具备 PG 扩展能力的场景。

### 网关路由管理

路由挂在**通配域名 `*`** 下，而不是默认域名 `<envId>-<appid>.<region>.app.tcloudbase.com` 本身，增删改都必须以 `*` 作为 domain：

```bash
tcb routes list -e <envId>
tcb routes delete '*' -e <envId> -p /cloudbase
tcb routes add -e <envId> -d '{"domain":"*","routes":[{"path":"/cloudbase","upstreamResourceType":"WEB_SCF","upstreamResourceName":"cloudbase","upstreamResourceVersion":"$LATEST","enablePathTransmission":true}]}'
tcb routes edit -e <envId> -d '{"domain":"*","routes":[{"path":"/cloudbase","enable":false}]}'
```

把默认域名当作 domain 传入时，CLI 会报「地域校验失败」而非「路由不存在」（3.9.5 的误导性错误），用 `*` 即可正常删除。当前三个 Web 路由（`/health`、`/cloudbase`、`/wechat`）均为 `WEB_SCF + $LATEST + enablePathTransmission`，由部署脚本在每次部署后校验并自动校正，不需要手工 `routes edit`。

路由变更后若仍返回旧状态（如已删路由仍报 `GATEWAY_ROUTE_DISABLED`），是默认域名走 CDN（`AccessType: CDN`）边缘缓存未过期，等待过期或刷新 CDN 即可，配置层面已生效。

---

## 七、集合与索引

设备鉴权集合由 cloudbase 函数管理，统一放公共设置 `SHARED_COLLECTIONS`（`cb_*`）；函数访问集合时若尚未创建会先创建，无需手工预建。所有集合权限设为「仅管理端可读写」，禁止客户端 SDK 直连。集合名统一由 [`packages/runtime/src/shared/collections.ts`](packages/runtime/src/shared/collections.ts)（共享鉴权集合）与 [`cloudfunctions/cloudbase/lib/constants.ts`](cloudfunctions/cloudbase/lib/constants.ts)（cloudbase 专属）定义。

| 集合 | 归属 | 索引与 TTL |
|------|------|------------|
| `cb_clients` | 共用 | 主键 `_id` = clientId；组合索引 `group + status` |
| `cb_pairings` | 共用 | 主键 `_id` = sha256(code)；TTL 索引 `expireAt` |
| `cb_sessions` | 共用 | 主键 `_id` = sha256(sessionToken)；TTL `expireAt`；唯一索引 `refreshHash`；组合 `clientId + status` |
| `cb_nonces` | 共用 | 主键；TTL `expireAt` |
| `cb_accounts` | cloudbase 专属 | 主键 `_id` = 别名；唯一索引 `appid` |
| `cb_request_logs` | cloudbase 专属 | 主键 = requestId；TTL 30 天；组合 `clientId + createdAt`；`eventType` |
| `cb_access_rules` | cloudbase 专属 | 配置单 `_id = access-control-config`；规则项 `_id = access-rule-<sha256(value)>`、`kind = rule`、按 `priority` 升序读取；文档 ID 不含冒号（CloudBase 约束） |
| `cb_usage` | cloudbase 专属 | 主键 `_id = current`；仅管理端读写；保存 15 分钟用量快照 |
| `cb_meta` | cloudbase 专属 | 主键 `_id = cloudbase-platform`；平台元数据 |
| `cb_quotas` | cloudbase 专属 | 设备日配额，带 `expireAt` |
| `cb_rate_limits` | cloudbase 专属 | 跨实例固定窗口限流，带 `expireAt` |
| `cb_lockouts` | cloudbase 专属 | 签名失败锁定，带 `expireAt` |
| `cb_circuits` | cloudbase 专属 | 云开发信息熔断状态 |

| 集合 | 归属 | 索引与 TTL |
|------|------|------------|
| `wx_accounts` | wechat 专属 | 主键 `_id` = 账号别名；唯一索引 `appid`；`status` |
| `wx_tokens` | wechat 专属 | 主键 `{appid}_{access_token\|jsapi_ticket}`；`expiresAt` |
| `wx_replies` | wechat 专属 | 主键 `{alias}_reply_{随机}`；组合 `account + enabled + priority` |
| `wx_events` | wechat 专属 | 主键 `msg_{MsgId}` 或派生摘要；TTL 30 天（`expireAt` 条件删除） |
| `wx_audit_logs` | wechat 专属 | 主键 = requestId；TTL 30 天 |
| `wx_users` | wechat 专属 | 主键 `{appid}_{openid}`；组合 `appid + lastMsgAt` |
| `wx_meta` | wechat 专属 | 主键 `wechat-platform`；平台元数据 |

集合在首次访问时自动创建，无需手工预建；审计、事件与治理集合按 `expireAt` 条件删除治理，不依赖平台 TTL。新环境首次启用需调用 `POST /cloudbase` 的 `action=platform.init` 建齐集合并写入元数据（重复调用幂等）。

> 旧设备需执行一次 `CLOUDBASE_OPS_MODE=1 pnpm exec tsx scripts/ops/backfill-device-actions.ts`，追加 `cloudbase.*` 动作权限；不执行则旧设备无法读取云开发信息。

### 来源准入管理

云函数入口守卫从 `cb_access_rules` 读取来源规则，在网关之后、鉴权之前判定是否放行。CloudBase 网关 OPA 策略无法读取 NoSQL，因此封禁决策落在函数入口；规则变更由实例内 60 秒 TTL 缓存承载，管理端写入主动失效缓存，跨实例最迟一个 TTL 生效。规则读取失败一律放行，避免数据库抖动造成全站不可用。

管理接口复用根路径 `/cloudbase`，以 `CLOUDBASE_APIKEY` 作为 `credential` 凭据（与配对码签发同一来源），HTTP 形态只接受 POST，`value` 必须是规范化 IP 或 IPv4 CIDR：

| action | 字段 | 作用 |
|---|---|---|
| `accessControl.config` | `enabled`、`mode`（`whitelist` / `blacklist`） | 切换准入开关与模式 |
| `accessRule.set` | `value`、`priority`、`enabled` | 新增或更新规则 |
| `accessRule.remove` | `value` | 删除规则 |
| `accessRule.list` | — | 回显配置与全部规则 |

白名单模式只放行命中规则的来源，黑名单模式只拒绝命中规则的来源；来源 IP 缺失时不拦截，由后续鉴权与限流守卫处理。规则只支持精确 IP 与 IPv4 CIDR，IPv6 仅支持精确地址。请求日志落库到 `cb_request_logs`，字段固定为 requestId / status / ok / durationMs / errorCode / clientIp / clientId / action / method / path / bodyBytes，TTL 30 天；配对码签发与平台初始化不写日志。云端地域封禁如需启用，须在 CDN 控制台「区域访问控制」按白名单勾选中国大陆与港澳台，与此处入口守卫独立生效。

---

## 八、运维命令

`scripts/` 按用途分组：`build/`（env 准备、esbuild 打包、产物自检）、`deploy/`（逐函数部署）、`gate/`（规范自检、覆盖率合并）、`ops/`（人工运维脚本，tsx 直连数据库）。

管理端脚本以服务端密据直连数据库，只在运维本机运行，需先在环境外设置 `CLOUDBASE_ENV_ID`、`CLOUDBASE_MASTER_KEY`、`CLOUDBASE_OPS_MODE=1`、`TENCENTCLOUD_SECRETID`、`TENCENTCLOUD_SECRETKEY`：

| 脚本 | 用途 |
|------|------|
| `scripts/ops/issue-pairing-code.ts` | 生成一次性配对码（只显示一次） |
| `scripts/ops/revoke-device.ts` | 停用设备并吊销其全部会话 |
| `scripts/ops/backfill-device-actions.ts` | 为已配对设备追加 `cloudbase.*` 动作权限 |

---

## 九、测试与门禁

| 命令 | 用途 |
|---|---|
| `pnpm run typecheck` | TypeScript 类型检查 |
| `pnpm run lint` | ESLint 全仓检查 |
| `pnpm run test` | 单元测试（不连库、不加载真实 SDK，js-sdk alias 到测试桩） |
| `pnpm run test:integration` | 集成测试（需 `CLOUDBASE_TEST_ENV_ID`，指向独立测试环境；未设置全部跳过） |
| `pnpm run test:coverage` | 单元 + 集成 v8 覆盖率合并 |
| `pnpm run check:standards` | 规范门禁，失败非零退出 |
| `pnpm run verify:bundle` | 产物结构、依赖与可加载性自检 |
| `pnpm audit` | 依赖安全审计 |

门禁当前只在本地执行（仓库尚未接入 CI），`cloudfunctions/**`、`packages/**` 或 `__tests__/**` 有变更时须依次运行上述命令，只做只读校验、不做部署。`check:standards` 共 11 项规则：目录结构、配置收口、包络构造、共享层边界、运行时纯净、契约一致、目录命名、函数间隔离、清单有效性、脚本入口、CLI 边界。其中「清单有效性」要求 `package.json` 可被严格 `JSON.parse`（不得带 UTF-8 BOM）、可部署目录的 `name` 与目录名一致、`main` 若声明必须指向真实文件；「`process.env` 只能出现在 `lib/config.ts`」另由 ESLint `no-restricted-syntax` 在编辑器与 CI 双重拦截（`cloudfunctions/**` 与 `packages/runtime/src/middleware/**` 生效，`scripts/` 运维脚本为既定例外）。

`pnpm run test:coverage` 依次运行 unit（`vitest.config.mts` + SDK 桩）与 integration（`vitest.integration.config.mts` + 真实 SDK）两份 v8 覆盖率，由 `scripts/gate/merge-coverage.mjs` 按键合并后统一判定：共享层（`packages/runtime/src` 与 `packages/device-auth/src`）行 ≥32%、分支 ≥26%。阈值基于 2026-12-04 共享层 unit 实测（总计 33.45% / 27.27%）设定，略低于实测以留波动余量；集成部分需 `CLOUDBASE_TEST_ENV_ID` 与管理员凭据，未配置时集成报告为空、合并结果等同 unit 数据。

**只能人工确认的项**：续期是否无感、网关能力四项实测、设备绑定 UI 交互——按项目约定由用户手工验证，不通过截图代验。

---

## 十、已知限制

- 运行时通用中间件（令牌桶、窗口计数、失败计数、TTL 缓存）的状态仅在实例内存，多实例时全局上限约为「实例数 × 单实例阈值」；需严格全局一致时用分布式治理能力。`cloudbase` 函数已把设备级 QPS、失败锁定、日配额与熔断落库（`cb_rate_limits` / `cb_lockouts` / `cb_quotas` / `cb_circuits`），跨实例一致。
- 平台**不向函数注入临时凭据**（Event 与 Web 形态均如此，实测 `TENCENTCLOUD_SECRETID/SECRETKEY/SESSIONTOKEN` 均不存在）；数据库访问必须依赖服务端 API Key（`CLOUDBASE_APIKEY`），该密钥需人工创建与定期轮换。
- 函数类型创建后锁定，Event ↔ HTTP 只能删除重建；首次由 `--httpFn` 建出的路由可能被建成 `SCF` 类型，部署脚本每次部署后自动校验并校正为 `WEB_SCF + enablePathTransmission`（见第六节）。

---

## 十一、文档索引

### 项目与变更

| 文档 | 内容 |
|---|---|
| [`CHANGELOG.md`](CHANGELOG.md) | 架构决策、行为变更与历史版本记录 |

### 函数说明

| 文档 | 内容 |
|---|---|
| [`cloudfunctions/cloudbase/README.md`](cloudfunctions/cloudbase/README.md) | 设备鉴权、配对码、云开发信息与平台治理 API |
| [`cloudfunctions/health/README.md`](cloudfunctions/health/README.md) | 健康检查 API、配置探针与错误响应 |
| [`cloudfunctions/wechat/README.md`](cloudfunctions/wechat/README.md) | 公众号管理、代理、回调与设备会话代理 API |

### 包说明

| 文档 | 内容 |
|---|---|
| [`packages/cli/README.md`](packages/cli/README.md) | `cbf` 命令、参数、退出码与本地开发流程 |
| [`packages/runtime/README.md`](packages/runtime/README.md) | 入口工厂、路由、守卫、治理与调度 API |
| [`packages/runtime/src/middleware/README.md`](packages/runtime/src/middleware/README.md) | 请求/响应中间件、安全头、IP、JSON 与错误归一约定 |
| [`packages/device-auth/README.md`](packages/device-auth/README.md) | 配对、会话、验签、授权与失败锁定 API |
| [`packages/wechat-mp/README.md`](packages/wechat-mp/README.md) | 公众号能力白名单、HTTP 客户端、协议与被动回复 API |
| [`packages/wechat-mini/README.md`](packages/wechat-mini/README.md) | 小程序接口能力、固定域名客户端与 access_token 管理 |
| [`packages/admin-api/README.md`](packages/admin-api/README.md) | CloudBase 管理 API 调用与用量聚合 |
| [`packages/ai/README.md`](packages/ai/README.md) | AI 文本/JSON/流式生成、回退与模型预检 |

### 方案与安全

| 文档 | 内容 |
|---|---|
| [`docs/middleware-security.md`](docs/middleware-security.md) | 中间件安全设计、职责边界与自检项 |
| [`docs/wechat-gateway.md`](docs/wechat-gateway.md) | 微信公众号网关实现、API 与安全边界 |








