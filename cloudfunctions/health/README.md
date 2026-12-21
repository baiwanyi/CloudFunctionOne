# health 云函数

独立健康检查函数：`GET /health`，无鉴权、无业务守卫，用于存活探测与平台配置就绪度自省。

构建、部署、环境变量与门禁说明见 [`README.md`](../../README.md)。

## 形态与配置

| 项 | 值 |
|---|---|
| 形态 | HTTP（Web 函数），网关路由 `/health`，`enablePathTransmission: true` |
| 触发 | `function.config.ts` 的 `{ type: 'http', path: '/health' }` |
| 运行时 | Node.js 24.11，1024 MB / 60 s |
| 环境变量 | 无必填项；可选 `CLOUDBASE_MASTER_KEY`、`CLOUDBASE_MASTER_KEY_NEXT` |
| 选择策略 | `sync: 'required'`，始终构建 |

构建期由 http 触发生成 `server.js` 与 `scf_bootstrap`，业务代码只有一份 `main`，HTTP 直连与 `cbf invoke` 共用同一入口。本函数不访问数据库，不读取请求体，不回显任何配置取值。

## 源码结构

| 文件 | 职责 |
|---|---|
| `index.ts` | 入口组装：`defineFunction`、作用域、错误归一、路由、404/405、`Allow` 响应头与完成日志 |
| `function.config.ts` | 部署配置、http 触发与环境变量白名单的唯一来源 |
| `lib/scope.ts` | 健康作用域：基础字段之上承载配置探针与单调时钟起点 |
| `lib/config.ts` | 配置探针：唯一读取 `process.env` 的位置，结果按进程缓存 |
| `lib/response.ts` | 响应组装：成功、404/405 与异常兜底统一为 V4 四字段包络 |

## API 使用说明

### 线上请求

```bash
curl -i https://<env>.service.tcloudbase.com/health
```

| 方法 | 路径 | 鉴权 | 请求参数 | 说明 |
|---|---|---|---|---|
| GET | `/health` | 无 | 无 | 返回健康数据与配置就绪度 |
| 其它 | `/health` | 无 | — | 返回 `405 METHOD_NOT_ALLOWED`，并回写 `Allow: GET` |
| 任意 | 其它路径 | 无 | — | 返回 `404 NOT_FOUND` |

### 本地调用

```bash
pnpm run cbf dev --only health --port 3000 -w
curl http://127.0.0.1:3000/health

pnpm run cbf invoke health --event '{"httpMethod":"GET","path":"/health"}'
pnpm run cbf smoke --only health
```

`dev` 按 `function.config.ts` 的 http 触发转发，热重载且无需登录；`invoke` 直接调用 Event 形态入口；`smoke` 在进程内检查安全头与四字段包络。三者都不需要网络与登录，但会注入 `.env`。

## 响应格式

成功响应为 HTTP 200，使用 V4 四字段包络，`result` 直接承载健康数据：

```json
{
  "requestId": "…",
  "result": {
    "serverTime": 1796053012424,
    "windowSeconds": 300,
    "isConfigReady": true
  }
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `requestId` | string | 本次请求标识 |
| `result.serverTime` | number | 服务端当前时间戳，单位毫秒 |
| `result.windowSeconds` | number | 签名窗口秒数，固定为代码默认值 300 |
| `result.isConfigReady` | boolean | 平台配置是否就绪；配置缺失时为 `false`，仍返回 200 |

失败响应只带 `requestId`、`code`、`message`，不带 `result`：

```json
{
  "requestId": "…",
  "code": "NOT_FOUND",
  "message": "路径不存在"
}
```

| HTTP 状态 | `code` | 场景 |
|---|---|---|
| 400 | `BAD_REQUEST` | 输入解析失败 |
| 404 | `NOT_FOUND` | 路径不存在 |
| 405 | `METHOD_NOT_ALLOWED` | 非 GET 方法访问 `/health` |
| 413 | `PAYLOAD_TOO_LARGE` | 请求体超限 |
| 500 | `INTERNAL_ERROR` | 未识别异常；对外只回固定文案 |

## 配置探针

- `lib/config.ts` 通过 runtime 的 `probeEnv` 检查 `CLOUDBASE_MASTER_KEY` 是否存在且为 32 字节 base64；填写 `CLOUDBASE_MASTER_KEY_NEXT` 时一并校验形状。
- 探测结果按进程缓存；环境变量变更需重启实例才会反映到 `isConfigReady`。
- `missingKeys` 仅用于内部诊断，不进入响应；响应不暴露配置取值、缺失项名称、环境 ID 或数据库信息。
- 签名窗口固定取代码默认值，不读取环境变量；`isConfigReady` 仅表示平台配置就绪，不等同于业务参数完整校验。

## 约束

- 只回显 `serverTime`、`windowSeconds`、`isConfigReady` 与 `requestId`，不读取或回显请求体、密钥取值、环境 ID 与数据库信息。
- 不引用任何其它云函数模块；配置判定委托通用 `packages/runtime/src/shared/env-probe.ts` 完成。
- 配置读取收口在 `lib/config.ts`，并在创建作用域时注入；入口与其它模块不直接读取 `process.env`。
- 耗时由 `index.ts` 的完成钩子用 `performance.now() - scope.startMono` 计算，只写入结构化请求日志，不进入响应包络；V4 包络没有 `meta` 字段。
- 请求日志使用 `packages/runtime/src/shared/request-log.ts` 的结构化单行输出，不落库；字段包含 `requestId`、`status`、`ok`、`durationMs`、`errorCode`、`clientIp`、`clientId`、`action`、`method`、`path`、`bodyBytes`。
- 安全响应头沿用 `DEFAULT_SECURITY_HEADERS`，由 runtime 统一输出。

更多框架说明见 [`README.md`](../../README.md)。
