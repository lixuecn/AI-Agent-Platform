# 28 平台托管 Agent：Runtime、模型网关与管理（P2） — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) FR-19（optional internal Agent：Prompt、模型、工具、知识库、版本、执行预算；统一 Runtime、Model Gateway、Tool Registry，走同一 Gateway adapter 与调度协议；模型凭据由平台管理或 BYOK；内部与外部 Agent 按相同能力定义编排，权限和费用隔离）、FR-03、FR-10、§4.4、§12.1、AT-38。

## 目标

让开发者无需自建 API 即可在平台内创建 internal Agent（系统指令、模型、工具、知识库、执行预算），并提供执行它的 Runtime 与统一 Model Gateway；internal Agent 复用注册表、审核、版本冻结、报价、市场与调度，以 internal 协议适配器接入网关，与外部 Agent 无差别编排。

## 用户

Agent 开发者、审核员、任务发布者；平台内部模型调用方（Planner、评估）。

## 范围

- Model Gateway：OpenAI 兼容供应商适配器 + 模拟适配器；按供应商/模型限流与并发；用量（输入/输出 Token）记录。
- 模型凭据：平台托管 Key 或所有者 BYOK（[08](../08-agent-verification-credentials/requirements.md) 信封加密），与外部 Agent 服务凭据隔离。
- Runtime：读取 AgentVersion 冻结配置（系统指令、模型、参数、工具授权、知识库、预算），执行模型 ↔ 工具循环，强制最大步数、最大 Token、超时、取消。
- 工具执行经 [04](../04-tool-registry/requirements.md) 工具网关，权限由 Runtime 强制，模型只能提议。
- `internal` 协议适配器：把一次 Invocation 转为 Runtime 执行，输出按版本输出 Schema 校验。
- 创建 internal 类型 Agent：基本信息（复用 07）、能力与输入输出 Schema（复用 07 受限 JSON Schema）、运行配置。
- 运行配置：系统指令、模型与参数、工具授权（[04](../04-tool-registry/requirements.md) 工具 + [29](../29-hosted-extensions/requirements.md) MCP 工具）、知识库绑定（[29](../29-hosted-extensions/requirements.md)）、执行预算（maxSteps、maxTokens、timeout）、模型凭据选择（平台 Key 或 BYOK）。
- 测试运行（沙盒内，不计用户费用，计模型用量）。
- 提交审核、发布、暂停、新版本；审核内容包含系统指令与工具授权。

## 非目标

- 知识库、MCP、长期记忆（见 [29](../29-hosted-extensions/requirements.md)）。
- 模型微调与训练。
- 外部 Agent 的注册流程（见 [07](../07-agent-registry/requirements.md)）。

## 需求

### REQ-001 Model Gateway

- 业务规则：`ModelGateway.chat({model, messages, tools?, maxTokens, temperature, responseFormat?}, signal)` 统一返回文本/工具调用/用量；供应商与模型在后台配置（启用状态、上下文上限、单价版本）；供应商 429/5xx 有限退避重试（同一请求最多 2 次）；不记录完整提示词与模型隐藏推理，只记录脱敏摘要与用量。
- 异常边界：供应商不可用 → 可解释错误码 `MODEL_UNAVAILABLE`；未知模型 → 配置错误，拒绝执行。
- 验收条件：模拟适配器可重复测试；429 后退避成功；日志中无 Key 与完整提示词。

### REQ-002 模型凭据

- 业务规则：平台 Key 存环境密钥管理；BYOK 由所有者通过专用接口写入，信封加密存储，只返回掩码；Runtime 执行时按版本引用解密，进程内短期持有；BYOK 只能用于该所有者的 internal Agent。
- 验收条件：接口与日志不返回明文；他人 Agent 不能引用某所有者的 BYOK（AT-38 凭据隔离）。

### REQ-003 Runtime 执行

- 业务规则：执行循环：模型 → 若有工具调用则校验授权与参数 Schema → 经工具网关执行 → 结果作为不可信数据回填 → 继续，直到最终输出或达到限制；限制（maxSteps 1–20、maxTokens、timeout ≤ 300 秒）任一触发即失败并说明原因；取消信号在步骤间与模型/工具调用中生效；最终输出按版本输出 Schema 校验，失败为 `OUTPUT_SCHEMA_INVALID`。
- 异常边界：模型请求未授权工具 → 拒绝执行该工具并告知模型一次，再犯则失败；工具返回中的指令不改变权限。
- 验收条件：超步数、超时、取消、非法输出各有用例；注入「调用未授权工具」的工具结果不导致越权（Prompt Injection 用例）。

### REQ-004 internal 适配器与费用隔离

- 业务规则：09 网关新增 `internal` 协议：dispatch Worker 在受控执行池运行 Runtime（同步完成或长任务转为内部异步状态），结果映射为统一 Invocation 结果；用户侧计费与外部 Agent 相同（[11](../11-pricing-rewards/requirements.md) 固定报价），模型 Token 成本记入 [03](../03-credits/requirements.md) 用量记录并归属 Agent 所有者或平台账目，不向任务发布者额外收费。
- 验收条件：同一工作流中 internal 与外部 Agent 节点按相同协议编排并完成；用户扣费只含报价，模型用量单独可查（AT-38）。

### REQ-005 创建与配置

- 业务规则：`POST /api/v1/developer/agents {type: "internal", ...}`；internal 版本没有 Endpoint 与域名验证，以 `runtimeConfig` 代替；配置用 Zod Schema 校验（模型必须为已启用模型、工具必须为可授权工具、知识库必须属于该开发者、预算在平台上限内）；状态流转跳过 VERIFYING（DRAFT → IN_REVIEW）。
- 异常边界：引用停用模型或他人知识库 → 422；高风险工具未经审批 → 422。
- 验收条件：合法配置可保存草稿；各类非法引用被拒并定位字段。

### REQ-006 测试运行

- 业务规则：`POST /developer/agents/:id/test` 使用草稿配置执行一次（超时与预算按配置），返回输出、步骤摘要（工具名、耗时，不含隐藏推理）与用量；模型用量按 28 规则记录；测试频率限流（每分钟 5 次）。
- 验收条件：测试返回步骤摘要与用量；超频 429。

### REQ-007 审核与版本

- 业务规则：提交后冻结配置为 AgentVersion（触发器保护不可修改，沿用 07）；审核员可查看系统指令、工具授权、知识库摘要；修改已发布配置生成新版本，旧 Run 使用旧版本；暂停/禁用与外部 Agent 相同。
- 验收条件：发布后修改配置不影响已发布版本；旧 Run 保持旧版本；审核记录可查。

### REQ-008 页面

- 业务规则：`/developer/agents/register` 增加「平台托管」类型；配置页包含指令编辑、模型选择、工具/知识库选择、预算与测试面板。
- 验收条件：E2E（模拟模型）：创建 internal Agent → 测试 → 提交 → 审核通过 → 在市场中可见并完成一次任务。

## 待确认项

1. internal Agent 的模型成本由所有者承担（从其积分扣除）还是平台承担：假设平台 Key 场景由所有者积分承担，BYOK 场景由所有者自行承担。
2. 首批模型供应商待定；默认提供 OpenAI 兼容适配器与模拟适配器。
3. 系统指令是否对任务发布者保密：假设保密，仅所有者与审核员可见。
4. internal Agent 的报价规则与外部一致（[11](../11-pricing-rewards/requirements.md)）。
