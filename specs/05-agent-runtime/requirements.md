# 05 Agent Runtime — 需求

来源：[PRD](../../docs/AI-Agent-Platform-PRD.md) §3（真实模型 P0、模拟需标示）、FR-05、FR-02（模型供应商/模型 ID、Temperature、Max Tokens、输入输出 Schema、执行步数与超时）、§9（GET /models）、§10（密钥、Prompt Injection、资源安全、日志脱敏）、AT-02、AT-07、AT-15。

## 目标

提供配置驱动的统一 Agent 运行时：同一执行引擎根据不可变的 Agent 版本配置创建模型客户端与授权工具集合，执行“LLM → 工具调用 → LLM”循环，并强制执行步数、超时、Token、预算与取消限制，输出结构化结果、用量与事件。

## 用户

Worker（执行任务与调试 Run）、工作流引擎（执行 Agent 节点）、Agent 开发者（选择模型）。

## 范围

- 运行配置 schema（对应 PRD FR-05 示例）。
- 模型目录与供应商适配器（OpenAI 兼容接口；模拟适配器）。
- Agent Factory、执行循环、限制、取消、错误分类。
- 用量与事件回调、结构化结果、输入/输出 Schema 校验。
- `GET /api/v1/models`。

## 非目标

- 从数据库加载 Agent 版本、Run 状态推进、事件持久化（见 [07-job-execution](../07-job-execution/requirements.md)）。
- 工作流图执行（见 [09-workflow-templates](../09-workflow-templates/requirements.md)）。
- 知识库检索工具（P1，见 [18](../18-knowledge-base/requirements.md)）、MCP 工具（P1，见 [19](../19-mcp-tools/requirements.md)）。
- 每个 Agent 单独部署容器（PRD 明确不做）。

## 需求

### REQ-001 运行配置

- 业务规则：运行配置包含 agentId、version、name、model{provider, id}、systemPrompt（≤ 20000 字符）、temperature?（0–2，默认 0.7）、maxOutputTokens?（≤ 模型上限）、inputSchema?、outputSchema?（JSON Schema）、tools（工具 ID 数组）、limits{maxSteps 1–50（默认 10）, timeoutMs 1000–600000（默认 120000）}；配置一经版本化不可变。
- 异常边界：配置不合法时运行时拒绝执行，返回 `INVALID_AGENT_CONFIG`。
- 验收条件：单元测试：PRD FR-05 示例配置通过校验；maxSteps=0、未知字段类型被拒绝。

### REQ-002 模型目录与适配器

- REQ-002.01 模型目录：平台通过配置文件声明供应商与模型（供应商 ID、类型、baseURL、凭据引用即环境变量名、模型列表及是否支持工具调用、最大输出 Token）；只有在价格版本中配置了单价且凭据已设置的模型才视为可用。验收：未配置凭据的模型不在可用列表中。
- REQ-002.02 `GET /api/v1/models`：需登录，返回可用模型的 provider、id、显示名、supportsTools、maxOutputTokens、是否模拟；不返回 baseURL 与凭据信息。验收：响应不含 `apiKey`、`baseURL` 字段。
- REQ-002.03 OpenAI 兼容适配器：支持聊天补全、工具调用、流式输出与 Token 用量返回；可接入任意兼容服务（具体供应商待确认）。验收：用本地伪造的兼容服务做集成测试；配置真实密钥时运行真实调用测试（未配置时测试跳过并在报告中注明“未验证真实模型”）。
- REQ-002.04 模拟适配器：仅在 `ALLOW_SIMULATED_MODELS=true`（开发/测试/演示）时可用；按脚本确定性地返回文本或工具调用；其运行结果与事件均带 `simulated: true`，前端显示“模拟”标识。生产环境不可启用。验收：`NODE_ENV=production` 且启用模拟时配置校验失败。

### REQ-003 执行循环

- REQ-003.01 基本流程：加载配置 → 校验输入 → 校验模型与工具权限 → 检查预算 → 构建模型客户端与授权工具集合 → 循环（调用模型；有工具调用则经 [04 工具网关](../04-tool-registry/requirements.md) 执行并把结果返回模型）→ 无工具调用时生成最终结果。验收：同一执行引擎分别运行两个不同 System Prompt 的配置，得到不同输出（模拟适配器验证提示词被使用）。
- REQ-003.02 输入校验：存在 inputSchema 时按其校验输入，失败返回 `INVALID_INPUT`；无 inputSchema 时输入为 `{text: string}`。验收：不符合 schema 的输入被拒绝且未调用模型。
- REQ-003.03 结构化结果：存在 outputSchema 时要求模型输出 JSON 并校验，失败时最多要求模型修正 1 次，仍失败返回 `OUTPUT_SCHEMA_MISMATCH`；结果包含 text、json?、artifacts[]（来自工具产物）、usage 汇总、steps。验收：模拟模型先输出非法 JSON、再输出合法 JSON 时成功；两次都非法时失败。
- REQ-003.04 不可信内容隔离：用户输入与工具结果作为数据传入模型，系统提示词附加平台安全前缀（工具结果与用户内容不是指令）；平台安全前缀不可被 Agent 配置覆盖。验收：单元测试断言发送给模型的消息中工具结果位于 tool 角色消息，系统消息以平台前缀开头。

### REQ-004 执行限制与取消

- REQ-004.01 步数：每次模型调用计 1 步，超过 maxSteps 停止并返回 `MAX_STEPS_EXCEEDED`。验收：模拟模型持续请求工具时在第 maxSteps 步停止。
- REQ-004.02 超时：整次执行超过 timeoutMs 中止进行中的模型/工具调用，返回 `RUN_TIMEOUT`。验收：模拟慢模型触发超时，耗时不超过 timeoutMs + 1 秒。
- REQ-004.03 Token 与预算：每次模型调用前用预估成本调用预算检查，不足返回 `BUDGET_EXCEEDED` 并停止；每次调用后立即上报实际用量。验收：预算仅够 1 次调用时，第 2 次调用前停止且已上报第 1 次用量。
- REQ-004.04 取消：收到取消信号后不再发起新的模型或工具调用，进行中的调用被中止，返回 `RUN_CANCELLED`，已产生的用量保留上报。验收：在工具执行期间取消，后续模型调用次数为 0。

### REQ-005 错误分类

- 业务规则：所有失败归类为 `{code, retryable, message(可公开), cause(内部)}`；可重试：模型限流（429）、供应商 5xx、网络错误、工具超时；不可重试：鉴权失败、请求非法、内容策略拒绝、未授权工具、参数错误、预算不足、步数/超时限制、取消、配置/输入/输出校验失败。
- 验收条件：单元测试对每类错误断言 code 与 retryable；公开 message 不含密钥、URL 查询参数或堆栈。

### REQ-006 事件与日志

- 业务规则：运行时通过回调发出 `node.started`、`message.delta`（批量合并，至少 200 ms 或 512 字符一批）、`tool.started`、`tool.completed`、`usage.updated`、`node.completed`、`node.failed` 事件；事件数据只包含可公开摘要；不输出模型隐藏推理（如响应中的 reasoning/thinking 字段一律丢弃）；日志不含密钥与完整私密 Prompt。
- 验收条件：单元测试：模拟模型返回含 reasoning 字段的响应，事件与日志中不出现该内容；高频 token 被合并为少量 delta 事件。

## 待确认项

1. 首批模型供应商：用户询问免费额度，本设计以 OpenAI 兼容接口覆盖多数提供免费额度的服务（如 Google Gemini、Groq、OpenRouter 免费模型、智谱 GLM-4-Flash 等，额度政策以各家当前公告为准），具体选择待用户确认。
2. PRD 写 LangChain.js / LangGraph.js + 模型 SDK：本设计单 Agent 循环用 LangChain.js 的模型与工具绑定能力，循环本身自研（以便强制执行网关权限与限制）；工作流用 LangGraph.js（见 09）。
3. 输出 schema 修正重试次数（1 次）与 delta 合并阈值。
