# 05 Agent Runtime — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- Agent 运行时：LangChain.js / LangGraph.js + 模型 SDK，代码位于 `packages/agent-runtime`（Factory、executor、model adapters）（来源：PRD §7.1、§7.4）。
- 运行步骤与必须能力：模型适配器、工具注册中心、执行限制、取消信号、错误分类、用量记录；密钥服务端管理，配置只存凭据引用（来源：PRD FR-05）。
- LLM 选择工具，执行权限由 Runtime 强制判断（来源：PRD §7.3）。
- 日志不展示模型隐藏推理（来源：PRD FR-05 验收、FR-09）。
- 可复用模块：04 的 `ToolGateway`、`ToolRegistry`（[04 design](../04-tool-registry/design.md)）；03 的 `canSpend`/`recordUsage`/价格版本；01 的脱敏工具与错误码。
- 测试命令：`pnpm test`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 运行配置 schema（关联 REQ-001）
  - 实现方案：`packages/contracts/src/agent-config.ts` 定义 `agentRuntimeConfigSchema`（Zod，`.strict()`），字段与默认值见 REQ-001；inputSchema/outputSchema 字段先用 `z.record(z.unknown())`，再用 ajv `compile` 验证其本身是合法 JSON Schema（draft 2020-12）。导出类型 `AgentRuntimeConfig`，供 06（保存版本）与本包使用。
  - 涉及文件：`packages/contracts/src/agent-config.ts`、`packages/agent-runtime/src/config/validate.ts`（新增）。
  - 接口与数据变化：共享 schema。
  - 验证方式：`agent-config.spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 模型目录与适配器（关联 REQ-002）
  - 实现方案：
    - DES-002.01 `config/model-providers.json`（仓库内、无密钥）：`[{id, type:'openai-compatible'|'mock', baseURL?, apiKeyEnv?, models:[{id, label, supportsTools, maxOutputTokens}]}]`；`ModelCatalog.load(path, env, priceVersion)` 计算可用模型（凭据环境变量存在 + 价格已配置 + 模拟开关）。
    - DES-002.02 `ModelAdapter` 接口：`invoke({messages, tools, temperature, maxTokens, signal, onDelta}) → {message, toolCalls[], usage{inputTokens, outputTokens}}`。`OpenAICompatibleAdapter` 基于 `@langchain/openai` 的 `ChatOpenAI`（`configuration.baseURL`、`apiKey` 从 `process.env[apiKeyEnv]` 读取，`streamUsage: true`），`bindTools` 传入 04 生成的 JSON Schema；忽略响应中的 reasoning 内容。
    - DES-002.03 `MockModelAdapter`：构造时接收脚本（按调用序号返回文本、JSON 或工具调用），默认脚本回显 systemPrompt 摘要 + 用户输入；`simulated: true`。
    - DES-002.04 API `ModelsModule`：`GET /models`。
  - 涉及文件：`config/model-providers.json`、`packages/agent-runtime/src/models/{catalog.ts,adapter.ts,openai-compatible.ts,mock.ts}`、`apps/api/src/models/{models.module.ts,models.controller.ts}`、`packages/contracts/src/models.ts`（均新增）。
  - 接口与数据变化：`GET /api/v1/models`；环境变量 `MODEL_PROVIDERS_FILE`、`ALLOW_SIMULATED_MODELS`、各供应商密钥（名称由配置声明）。
  - 验证方式：`catalog.spec.ts`；`openai-compatible.int-spec.ts`（本地 HTTP 伪造服务器，返回流式与工具调用）；`real-model.int-spec.ts`（有密钥才运行）；`models.int-spec.ts`（字段白名单）。
  - 完成证据：待开发
- [ ] DES-003 Agent Factory 与执行循环（关联 REQ-003、REQ-004）
  - 实现方案：`createAgentRun({config, input, context})`，context：runId、nodeId、userId、usageKeyPrefix、`signal`、`budget`、`toolGateway`、`emit(event)`、`log`。`AgentExecutor.run()`：
    1. `validateConfig`、ajv 校验输入；
    2. 组装消息：`system = PLATFORM_GUARD_PREFIX + config.systemPrompt`；用户输入作为 user 消息（JSON 输入序列化后放入代码块）；
    3. 合并信号 `AbortSignal.any([context.signal, AbortSignal.timeout(limits.timeoutMs)])`；
    4. 循环 step=1..maxSteps：`budget.canSpend(estimate)`（估算 = 当前消息 Token 粗估 + maxOutputTokens 按单价计算）→ `adapter.invoke` → `budget.recordUsage`（幂等键 `<context.usageKeyPrefix>:<nodeId>:llm:<step>`，前缀由调用方提供，见 [07 DES-007](../07-job-execution/design.md)）→ 有 toolCalls 时逐个 `toolGateway.invoke`（调用序号 `callSeq`），把结果（或错误码）作为 tool 消息追加；否则退出循环；
    5. outputSchema 校验与 1 次修正；
    6. 返回 `AgentRunResult`。
    超时与取消的区分：`context.signal.aborted` → `RUN_CANCELLED`，否则超时 → `RUN_TIMEOUT`。
  - 涉及文件：`packages/agent-runtime/src/{factory.ts,executor.ts,messages.ts,guard-prefix.ts,estimate.ts,result.ts}`（新增）。
  - 接口与数据变化：包 API `createAgentRun`。
  - 验证方式：`executor.spec.ts`（两种 Prompt、输入校验、schema 修正、maxSteps、超时、预算、取消、消息角色）。
  - 完成证据：待开发
- [ ] DES-004 错误分类（关联 REQ-005）
  - 实现方案：`RuntimeError{code, retryable, publicMessage, cause}`；`classifyError(e)`：识别 OpenAI SDK 的 `status`（401/403 → MODEL_AUTH_FAILED 不可重试；400 → MODEL_BAD_REQUEST；429 → MODEL_RATE_LIMITED 可重试；≥500 → MODEL_UNAVAILABLE 可重试）、`AbortError`、网络错误码（ECONNRESET、ETIMEDOUT → 可重试）、`ToolError` 透传 retryable；`publicMessage` 使用中文固定文案表，不拼接原始错误。错误码加入 contracts `errors.ts`。
  - 涉及文件：`packages/agent-runtime/src/errors.ts`、`packages/contracts/src/errors.ts`（修改）。
  - 接口与数据变化：新增错误码。
  - 验证方式：`errors.spec.ts`。
  - 完成证据：待开发
- [ ] DES-005 事件发射与合并（关联 REQ-006）
  - 实现方案：事件类型定义在 `packages/contracts/src/run-events.ts`（与 PRD §9.2 协议一致：type、runId、nodeId、timestamp、data；sequence 由 07 持久化时分配）。`DeltaBuffer`：累积 delta，满 512 字符或 200 ms 定时刷新，结束时 flush。`sanitizeForEvent()` 去除 reasoning 字段、截断工具参数摘要。
  - 涉及文件：`packages/contracts/src/run-events.ts`、`packages/agent-runtime/src/events/{delta-buffer.ts,sanitize.ts}`（新增）。
  - 接口与数据变化：共享事件类型。
  - 验证方式：`delta-buffer.spec.ts`（fake timers）、`sanitize.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. **PRD 之外的依赖**：ajv（校验开发者提供的任意 JSON Schema，Zod 无法直接执行 JSON Schema）；`@langchain/openai`（PRD 指定 LangChain.js，OpenAI 兼容接口覆盖多家供应商）。
2. **循环自研 vs LangGraph 预置 Agent**：为保证每次工具调用都经过网关的权限、预算和幂等检查，并精确计步，单 Agent 循环不用预置的 ReAct Agent，而是在 LangChain 模型接口上自研。
3. 模型供应商：同 requirements.md 待确认项 1。
