# 05 外部 Agent 协议契约与独立示例服务 — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) §3（P0 三个真实可调用能力示例）、FR-02（独立 provider 示例、mock/live 区分）、§8（Marketplace HTTP v1：8.1–8.5、8.7、8.8）、§9（独立部署、示例服务交付、部署步骤、运维责任）、AT-03、AT-04、AT-08。

## 目标

定义平台与外部 Agent 之间的 `marketplace-http-v1` 协议契约（含 `legacy-messages` 兼容模式），并交付一个可独立部署的示例服务：同一进程暴露文案、图片、代码三种能力，至少文本与图片可真实调用模型，支持同步与一个可持久化的异步示例。

## 用户

Agent 开发者（参考示例接入）、平台网关（按契约调用）、测试与演示人员。

## 范围

- 协议契约（Zod + JSON Schema 导出）：健康响应、任务请求、同步 200 结果、异步 202 受理、状态查询、错误结构、状态枚举、`legacy-messages` 请求与响应、示例常量。
- 独立示例服务 `agent-provider-service/`：健康检查、Bearer 认证、三个能力 Endpoint、幂等（持久化）、异步任务与状态查询、mock/live 模式、Dockerfile、`.env.example`、运行说明。
- 契约测试工具：对任意服务地址执行协议一致性检查（供开发者自测，也被 09 的接口测试复用）。

## 非目标

- 平台侧调用、出站安全、结果标准化（见 [09](../09-agent-gateway/requirements.md)）。
- Webhook 回调与流式事件（P1，见 [20](../20-agent-webhooks/requirements.md)）。
- 取消接口（P1，协议中只声明可选字段，示例服务不实现）。
- SDK（P2，见 [30](../30-a2a-sdk/requirements.md)）。
- 执行模型生成的代码（PRD FR-02：代码生成不等于自动执行）。

## 需求

### REQ-001 协议契约

- REQ-001.01 请求：`{protocolVersion:"marketplace-http-v1", jobId, runId, nodeId, invocationId, agentVersion, input, attachments[], limits{timeoutSeconds}, callback:null}`；请求头 `Authorization: Bearer`、`Idempotency-Key`、`X-Request-Id`、`Content-Type: application/json`（PRD §8.1、§8.3）。
- REQ-001.02 响应：同步 200 `{protocolVersion, invocationId, status:"SUCCEEDED", output{text, artifacts[]}, usage?}`；异步 202 `{protocolVersion, invocationId, externalTaskId, status:"ACCEPTED", pollAfterMs?}`；状态查询 `{..., externalTaskId, status, updatedAt, output?, error?}`，状态只允许 ACCEPTED / RUNNING / SUCCEEDED / FAILED / CANCELLED；失败 `{invocationId, status:"FAILED", error{code, message, retryable}}`（PRD §8.4、§8.5、§8.7）。
- REQ-001.03 产物描述：`{type: image|file|text, mimeType, url, name?, size?}`；url 必须为 https（本地测试模式除外，见 09）。
- REQ-001.04 `legacy-messages`：请求 `{messages:[{role, content}]}`，响应 `{text}`（PRD §8.8）。
- REQ-001.05 示例常量与 JSON Schema 导出：契约包导出与 PRD 示例对应的示例对象；构建时导出 JSON Schema 文件，禁止远程 `$ref`。
- 验收条件：单元测试：PRD §8 中全部示例通过对应 Schema；未知状态、缺少 invocationId、非 https 产物 URL 被拒绝。

### REQ-002 示例服务：结构与认证

- 业务规则：独立目录 `agent-provider-service/`（可单独拷出为独立仓库：不依赖 monorepo 内部包，契约以生成的 JSON Schema 或复制的最小校验实现使用）；Node.js 22 运行；`GET /health` 返回 `{status:"ok", protocolVersion}`，不泄露模型账户或内部信息；任务类接口要求 `Authorization: Bearer <AGENT_SERVICE_TOKEN>`，固定时间比较；缺失或错误返回 401；凭据不出现在日志与 URL。
- 验收条件：契约测试：无 Token 401、错误 Token 401、正确 Token 进入业务；日志中无 Token 明文。

### REQ-003 示例服务：三种能力

- REQ-003.01 文案 `POST /agents/copywriter/tasks`（同步）：input `{prompt(1–4000), tone?}`，output.text 为生成文案。
- REQ-003.02 图片 `POST /agents/image/tasks`（异步）：input `{prompt(1–4000), style?, size?}`，返回 202 与 externalTaskId；后台生成后状态 SUCCEEDED，output.artifacts 含一张图片的 https URL（服务自身提供的受 Token 保护或短期签名的下载地址），`GET /agents/image/tasks/:externalTaskId` 查询状态。
- REQ-003.03 代码 `POST /agents/code/tasks`（同步）：input `{prompt, language}`，output.text 为代码与说明；服务不执行生成的代码。
- REQ-003.04 legacy：`POST /api/copywriter`（`legacy-messages` 格式）返回 `{text}`，用于演示视频兼容适配器。
- REQ-003.05 模式：`MODEL_MODE=mock|live`。mock 返回确定性内容并在 output 中标注 `simulated: true`；live 通过可配置的模型适配器调用真实文本与图片模型（`MODEL_PROVIDER`、`MODEL_API_KEY`、`MODEL_ID`、`IMAGE_MODEL_ID`），Key 只在服务端环境变量中。
- 验收条件：mock 模式下三个接口契约测试通过；配置真实 Key 后人工执行文本与图片各一次真实调用并记录结果（未配置时在交付报告中注明，AT-04）。

### REQ-004 示例服务：幂等与持久化

- 业务规则：以 `Idempotency-Key`（= invocationId）+ 输入摘要持久化任务：同键同输入返回同一结果或同一受理 ID；同键不同输入返回 409；执行中重复请求返回同一 202 受理结果；支持按 invocationId 查询（解决首个受理响应丢失）；幂等记录保留 7 天。持久化使用文件型数据库，不依赖容器本地内存（PRD §9.3）。图片产物保存到服务的持久目录。
- 验收条件：契约测试：同键重复 POST 返回相同 externalTaskId；同键不同输入 409；重启服务后已完成任务仍可查询。

### REQ-005 部署交付

- 业务规则：Dockerfile（非 root、只含生产依赖、监听 0.0.0.0:3005）、`.dockerignore` / `.gitignore` 排除 `.env` 与密钥、`.env.example` 无真实值、README 运行说明（本地运行、Docker 运行、注册到平台的步骤、mock/live 切换与费用提示）。本地开发编排中可作为独立服务启动（Docker 网络 DNS 名 `provider`）。
- 验收条件：`docker build` 成功；容器启动后健康检查 200；按 README 在干净环境运行通过契约测试（AT-03）。

### REQ-006 契约测试工具

- 业务规则：提供命令 `pnpm provider:contract <baseUrl> --token <token>`：依次检查 health、认证失败、同步任务、异步受理与轮询至终态、幂等重放与冲突、错误结构，输出逐项结果；只对显式给定的地址执行，不扫描网络。
- 验收条件：对示例服务全部通过；对故意返回错误结构的桩服务报告具体失败项。

## 待确认项

1. 示例服务语言：假设 Node.js（PRD FR-02 要求至少一种完整示例），Python 只在文档中给出说明。
2. 持久化方式：假设使用 Node 内置 `node:sqlite` 或 SQLite 依赖保存幂等记录与异步任务；正式服务方应使用其自己的数据库。
3. live 模式的模型供应商：PRD 不固定供应商，假设兼容 OpenAI 接口的文本与图片模型；真实调用费用由服务方承担。
4. 路径约定：PRD §8.1 为 `/agents/:capability/tasks`，§9.2 示例为 `/api/copywriter` 等；假设协议路径用前者，后者只作为 legacy 演示路径。
