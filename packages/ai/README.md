# AI 封装包（`cloudfunctionone/ai`）

在官方 `@cloudbase/js-sdk` 的 `app.ai()` 之上提供业务级封装：文本生成、结构化 JSON 生成、流式生成、统一超时、错误归一、主备模型回退与模型可用性预检。零第三方依赖，仅依赖官方 SDK 实例、类型与 `admin-api` 管理面 API 包。

包内不读取 `process.env`、不访问数据库；官方 AI 实例与 TCB 管理面凭据由调用方注入。

## 接入方式

包仅接受调用方注入的官方 `CloudBaseApp`（`@cloudbase/js-sdk` 实例）；下方示例中的 SDK 主入口为框架内部公共代码，仅供仓库内函数使用，消费端请自行构造官方 app。

```ts
import { CloudBaseApp } from 'cloudsdkone'
import { createAiServiceFromOfficial, checkAiModelAvailability } from 'cloudfunctionone/ai'

const app = CloudBaseApp.getInstance({ env, region, secretId, secretKey })
const ai = createAiServiceFromOfficial(app.raw.ai())

const { text, model, usage } = await ai.generateText({
    messages: [{ role: 'user', content: '用一句话解释分数加法' }],
    temperature: 0.3,
})
```

函数内按相对路径导入：`packages/ai/src`。

## 模型策略

- 官方调用形态：`app.raw.ai().createModel('cloudbase')` 取得 CloudBase 托管分组，具体模型 ID 放在 `generateText({ model, messages })` 的 `model` 字段。
- 默认策略 `DEFAULT_AI_MODEL_POLICY`：`provider: 'cloudbase'`，主模型 `primary: 'hy4-flash'`，备用模型 `fallbacks: ['deepseek-v4-flash']`。
- 主备回退：仅 `retryable` 错误（超时、网络、限流、5xx、404 模型不可用、空响应）会切换下一个候选模型；权限与未知错误不回退，避免无效消耗 token。
- 单次调用可用 `options.model` 覆盖主模型，候选按 `[model, ...fallbacks]` 去重后依次尝试。

## API

| 方法 | 参数 | 返回 | 说明 |
|------|------|------|------|
| `createAiService(options: AiServiceOptions)` | `{ ai: AiRuntime, models?, timeoutMs? }` | `AiService` | `timeoutMs` 默认 `DEFAULT_AI_TIMEOUT_MS=90000`，可设 60000–120000 的整数 |
| `createAiServiceFromOfficial(ai: AI, options?)` | 官方 `app.raw.ai()` 实例，`options` 为 `Omit<AiServiceOptions,'ai'>` | `AiService` | 同上传入官方实例，编译期校验端口兼容 |
| `generateText(input, options?)` | `AiTextInput`、`AiCallOptions` | `Promise<AiGenerationResult>` | 纯文本生成；`usage` 为 `{ prompt_tokens, completion_tokens, total_tokens }` |
| `generateJson<T>(input, options?)` | `AiTextInput`、`AiJsonOptions` | `Promise<AiJsonResult<T>>` | 前置系统提示要求仅输出 JSON；解析失败时附带上次输出追加修复对话重试；支持剥离 Markdown 代码围栏与截取结构片段；最终失败抛 `AI_INVALID_JSON`；`data` 的泛型 `T` 不做运行时校验（业务可用 zod 校验） |
| `streamText(input, options?)` | `AiTextInput`、`AiCallOptions` | `Promise<AiStreamResult>` | 启动阶段可重试错误回退备用模型；消费中的错误归一为 `AiServiceError` |
| `checkAiModelAvailability(options: AiPreflightOptions)` | `{ config: TcbApiConfig, provider?, model? }` | `Promise<AiModelAvailability>` | 经 `DescribeAIModels` 与 `DescribeManagedAIModelList` 判断环境是否启用目标模型；`reason` 为 `available` / `group-not-enabled` / `model-not-enabled` / `model-not-managed`；只读，任一请求失败直接抛错 |
| `enableAiModelGroup(config, groupName)` | `config: TcbApiConfig`, `groupName: string` | `Promise<void>` | 运维显式操作：调用 `UpdateAIModel` 将分组状态置为启用（Status=1）；业务请求链路不得自动调用 |
| `normalizeAiError(error, model)` | `error: unknown`、`model: string \| null` | `AiServiceError` | 错误归一，详见下表；`model` 用于定位与回退判断 |

超时通过官方 `generateText/streamText` 的 `{ timeout }` 选项透传给请求层；服务默认 `DEFAULT_AI_TIMEOUT_MS=90000`（90 秒），超时范围 60000–120000 毫秒。

### `normalizeAiError` 错误码

该函数把任意上游/SDK 错误归并为以下稳定错误码：

| code | category | retryable | 触发 |
|---|---|---|---|
| `AI_TIMEOUT` | timeout | true | 超时或 AbortError |
| `AI_PERMISSION_DENIED` | permission | false | HTTP 401/403 或鉴权失败文案 |
| `AI_INPUT_INVALID` | input | false | HTTP 400/422 或参数非法文案 |
| `AI_RATE_LIMITED` | quota | true | HTTP 429 或限流/配额文案 |
| `AI_MODEL_UNAVAILABLE` | upstream | true | HTTP 404 |
| `AI_UPSTREAM_ERROR` | upstream | true（5xx）/ false（未知） | HTTP ≥500 或未知错误 |
| `AI_NETWORK_ERROR` | network | true | 网络/连接/DNS 文案 |

`AI_EMPTY_RESPONSE`（空响应）与 `AI_INVALID_JSON`（JSON 解析失败）不由 `normalizeAiError` 产生，而是由 `service.ts` 在生成阶段直接构造 `AiServiceError` 抛出。

## 预检与计费

- 命令行：`cbf ai check [--provider <name>] [--model <id>]`，需要 `.env` 中 `CLOUDBASE_ENV_ID`、`CLOUDBASE_SECRET_ID`、`CLOUDBASE_SECRET_KEY`（可选 `CLOUDBASE_REGION`、`CLOUDBASE_SECRET_TOKEN`）；模型不可用时退出码 4。
- 资源点/账单用量与 AI 成本预算使用 `packages/admin-api` 的 `createUsageService`（`cloudfunctionone/admin-api`），返回环境套餐与资源点余量；本包不重复实现用量聚合。
- 上游 `DescribeEnvPostpayPackage` 预检未纳入本包（动作与参数未在本仓库或本地 CLI 中确认），留待真机核对后补充。

## 约束

- 参数校验先于创建请求与调用模型；`messages` 为空、角色非法、内容为空、非有限数值均抛 `AI_INPUT_INVALID`。
- 错误消息为中文固定文案，不回显上游原文；`cause` 仅保留在错误对象内供日志定位。
- 模型名属于配置常量，不接收用户输入直接拼装请求路径。

## 类型索引

| 类型 | 字段 |
|---|---|
| `AiRuntime` | `createModel(provider, options?): AiTextModel`（官方实例最小端口） |
| `AiTextModel` | `generateText(input, options?)`、`streamText(input, options?)` |
| `AiModelPolicy` | `provider`、`primary`、`fallbacks: readonly string[]` |
| `AiMessage` | 判别联合：`{ role, content }`，role 取 system/user/assistant |
| `AiMessageRole` | `'system' \| 'user' \| 'assistant'` |
| `AiModelRequest` | `model`、`messages`、`temperature?`、`top_p?` |
| `AiModelOutput` | `text`、`usage?`、`error?` |
| `AiModelStreamOutput` | `textStream`、`usage`、`error?` |
| `AiUsage` | `prompt_tokens`、`completion_tokens`、`total_tokens` |
| `AiTextInput` | `messages`、`temperature?`、`topP?` |
| `AiCallOptions` | `model?`、`timeoutMs?` |
| `AiJsonOptions` | 继承 `AiCallOptions`，另 `maxJsonRetries?`（0–3，默认 1） |
| `AiGenerationResult` | `text`、`model`、`usage` |
| `AiJsonResult<T>` | 继承 `AiGenerationResult`，另 `data: T`、`attempts` |
| `AiStreamResult` | `model`、`textStream`、`usage` |
| `AiService` | `generateText`、`generateJson`、`streamText` |
| `AiServiceOptions` | `ai: AiRuntime`、`models?`、`timeoutMs?` |
| `AiPreflightOptions` | `config: TcbApiConfig`、`provider?`、`model?` |
| `AiAvailabilityReason` | `'available' \| 'group-not-enabled' \| 'model-not-enabled' \| 'model-not-managed'` |
| `AiModelAvailability` | `provider`、`model`、`isAvailable`、`reason`、`enabledModels`、`isManaged` |
| `AiErrorCategory` | `'input' \| 'timeout' \| 'quota' \| 'permission' \| 'network' \| 'upstream' \| 'invalid-json'` |
| `AiServiceErrorInit` | `code`、`message`、`category`、`retryable`、`model?`、`cause?` |
| `AiServiceError` | 公开字段 `code`、`category`、`retryable`、`model`；静态方法 `AiServiceError.is(error): error is AiServiceError` |
| 常量 | `DEFAULT_AI_MODEL_POLICY`（cloudbase / hy4-flash / deepseek-v4-flash）、`DEFAULT_AI_TIMEOUT_MS`（90000） |
