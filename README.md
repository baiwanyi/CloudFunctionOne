# CloudFunctionOne

腾讯云开发云函数框架：以 `cbf` 命令链统一中间件接线、事件适配、V4 四字段响应包络、错误归一、打包、产物自检与部署，开发者只需维护 `cloudfunctions/` 下的函数目录。

## 特性

- **统一入口编排**：`defineFunction` 声明路由，事件解析、守卫链、响应渲染与四字段包络由框架统一处理，业务只写 handler。
- **四字段响应契约**：成功 `requestId + result`，失败 `code + message + requestId`；`result` 直接承载业务数据，无 `result.result` 与 `ok/action/meta` 等扩展字段。
- **完整治理能力**：实例缓存、限流、失败锁定、配额、熔断、幂等与任务锁，设备级治理落库以跨实例一致。
- **cbf 命令链**：本地多函数网关热重载、调用、进程内冒烟、esbuild 打包、产物自检、规范门禁与逐函数部署。
- **两种运行形态**：HTTP（Web 函数，URL 直连）与 Event（invoke / callFunction），共用业务代码；定时触发器按后端能力选择方案。
- **配置收口**：唯一配置源 `.env`，按函数裁剪环境变量白名单，构建期展开注入、密钥不落代码。

## 技术栈

- Node.js **24.11**（云函数运行时，本地集成测试也需 24.x）
- pnpm 11+
- `@cloudbase/js-sdk` `^4.1.0-beta.3`：供 `parseFunctionContext` 归一平台 context

## 快速开始

```bash
pnpm install                    # 根目录唯一一次安装
pnpm run prepare:env            # 可选：单独初始化 .env（build / deploy 会自动调用）
pnpm run typecheck
pnpm run lint
pnpm run test
pnpm run check:standards
pnpm run build
pnpm run verify:bundle
pnpm run cbf smoke --only health  # 本地冒烟，无需部署
pnpm run deploy                   # 需先 tcb login，默认仅部署变更的消费端函数
```

`cbf deploy` 支持 `--only <fn>`（单函数强制上传）、`--all`（含框架内建函数）、`--force`（忽略跳过判定）、`--skip-build` / `--skip-verify`、`--dry-run`。默认按产物摘要与云端 `ModTime` 跳过未变更函数；消费端通过 `pnpm run cloudbase:deploy --only <fn>` 调用时不要加 `--`。

> pnpm 12 首次安装可能提示 `ERR_PNPM_IGNORED_BUILDS`（esbuild 的 postinstall 被拦）。`pnpm-workspace.yaml` 已声明 `allowBuilds`（pnpm 11）与 `onlyBuiltDependencies`（pnpm 12）；若仍报错，执行一次 `pnpm approve-builds` 选择 esbuild。

## 新建一个云函数

新增函数只在 `cloudfunctions/<函数名>/` 落代码，五件套齐全：

```
cloudfunctions/health/
├── function.config.ts   # 唯一部署配置源
├── index.ts             # 事件入口，导出 main
├── lib/                 # 函数私有逻辑（含唯一环境读取口 config.ts）
├── package.json
├── tsconfig.json
└── README.md
```

以 `health` 为最小参考，`defineFunction` 声明路由，业务只负责 handler、作用域、错误归一与完成日志。硬约束：目录名 / `package.json#name` / `function.config.ts#name` 三者一致；`process.env` 只出现在 `lib/config.ts`；入口只做编排，业务在 `lib/`。完整步骤与验收清单见[使用文档](docs/使用文档.md)。

## 能力概览

| 包 | 职责 |
|---|---|
| `packages/runtime` | 零依赖运行时：入口编排、中间件、定时调度、跨函数契约 |
| `packages/device-auth` | 设备鉴权域：配对、会话、验签、授权、失败锁定 |
| `packages/wechat-mp` | 微信公众号协议与接口能力 |
| `packages/wechat-mini` | 微信小程序接口能力与 access_token 管理 |
| `packages/admin-api` | CloudBase 管理 API 调用与用量聚合 |
| `packages/ai` | 文本 / JSON / 流式生成、主备回退、错误归一、模型预检 |
| `packages/cli` | `cbf` 命令行：网关、调用、冒烟、构建、校验、部署 |

内置云函数：`health`（必选）、`cloudbase`（可选，设备鉴权与平台治理）、`wechat`（可选，公众号中转）。

## 消费端接入

通过 pnpm workspace 以 `workspace:*` 引用，云函数源码不复制到消费端：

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

典型顺序：`sync`（查可用函数）→ 在 `.env` 配置 `CLOUDBASE_FUNCTIONS` → `build` → `check` → `deploy`。`health` 始终构建，`cloudbase` / `wechat` 需列入白名单，留空时只构建 `health`。

## 文档导航

- [完整使用文档](docs/使用文档.md)：函数构建、配置与密钥、消费端接入、构建产物、部署、网关路由、集合索引、运维命令、测试门禁与已知限制。
- [运行时 API](packages/runtime/README.md) · [CLI 命令](packages/cli/README.md) · [设备鉴权](packages/device-auth/README.md) · [AI 封装](packages/ai/README.md)
- [安全设计](docs/middleware-security.md) · [公众号网关](docs/wechat-gateway.md) · [变更记录](CHANGELOG.md)

## 开发

```bash
pnpm run cbf dev --only health --port 3000 -w   # 多函数网关，热重载
pnpm run cbf invoke health --event '{"httpMethod":"GET","path":"/health"}'
pnpm run cbf smoke --only health                # 进程内冒烟
pnpm run test:integration                       # 需 CLOUDBASE_TEST_ENV_ID
pnpm run test:coverage
```

`cloudfunctions/**`、`packages/**` 或 `__tests__/**` 有变更时依次运行 `typecheck`、`lint`、`test`、`check:standards`、`build`、`verify:bundle`。续期是否无感、网关能力四项实测、设备绑定 UI 交互由用户手工验证。

## 许可证

本项目未指定开源许可证，暂不可对外分发。如需开源，请先确定许可证并补充 `LICENSE` 文件。
