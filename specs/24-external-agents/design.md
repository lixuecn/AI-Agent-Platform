# 24 外部 Agent 接入（P2） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 外部 Agent：注册信息、适配层、Run ID 与幂等键、回调签名防重放、受限出口与 SSRF 防护、失败分类（来源：PRD FR-17）。
- 工具接入 HTTP / A2A 适配 P2（来源：PRD §7.1）。
- 可复用模块：19 的 `safe-fetch`（[19 design](../19-mcp-tools/design.md)）；06 Agent/版本/审核；05 运行时（外部 Agent 作为另一种执行器）；07 `RunLifecycle`、事件、产物、用量、Outbox；09 工作流节点执行；15/19 的暂停与恢复（异步等待回调）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 数据模型与凭据存储（关联 REQ-001、REQ-002）
  - 实现方案：`Agent.kind`（INTERNAL/EXTERNAL）；外部配置并入版本快照 `config.external = {endpoint, protocol, protocolVersion, timeoutMs, healthPath, billing}`；`AgentCredential`（agentId、ciphertext、iv、keyVersion、updatedAt）使用 AES-256-GCM，主密钥来自 `CREDENTIALS_MASTER_KEY`（待确认 KMS）；`callbackSecret` 同样加密存储；`ExternalAgentHealth`（agentId、status、consecutiveFailures、lastCheckedAt）；`ExternalCallbackEvent`（eventId 主键、runId、receivedAt）用于去重。
  - 涉及文件：`schema.prisma`（修改）、`packages/agent-runtime/src/external/credentials.ts`（新增）。
  - 接口与数据变化：新增 3 张表、`agents.kind`。
  - 验证方式：`external-constraints.int-spec.ts`、`credentials.spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 注册、审核与健康检查（关联 REQ-001、REQ-002）
  - 实现方案：06 的 Agent schema 增加外部类型分支（无 systemPrompt/模型，改为 external 配置）；`PUT /agents/:id/credential`（只写）；外部 Agent 的私有发布也进入审核；Worker repeatable job 每 60 秒健康检查（safe-fetch，5 秒超时）更新健康表，11 的 `AgentHealthService` 读取。
  - 涉及文件：`packages/contracts/src/agents.ts`、`apps/api/src/agents/{agents.service.ts,agent-config.validator.ts}`（修改）、`apps/api/src/agents/credential.controller.ts`、`apps/worker/src/maintenance/external-health.ts`（新增）、`apps/api/src/market/agent-health.service.ts`（修改）。
  - 接口与数据变化：`PUT /agents/:id/credential`。
  - 验证方式：`external-register.int-spec.ts`、`external-health.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 适配层（关联 REQ-003、REQ-004）
  - 实现方案：`ExternalAgentExecutor` 实现与 `AgentExecutor` 相同的接口：构造请求并签名（`X-Platform-Timestamp`、`X-Platform-Signature`）→ safe-fetch POST → 200 同步结果：校验输出 schema、产物转存；202：Run（或节点）进入等待（复用暂停机制，释放 Worker），等待回调或 deadline。`POST /api/v1/external-callbacks/:runId/:nodeId`（公开路由）：校验签名、时间戳、eventId 去重 → 映射事件 → 终态结果时写入并通过 Outbox 恢复执行。协议适配器 `HttpV1Adapter`、`A2AAdapter`（按选定 A2A 版本实现任务发送与状态查询）。失败分类按 REQ-004；重试受 `idempotencySupported` 声明约束。
  - 涉及文件：`packages/agent-runtime/src/external/{executor.ts,signing.ts,adapters/http-v1.ts,adapters/a2a.ts,artifacts.ts}`、`apps/api/src/external-callbacks/*`（新增）；`apps/worker/src/run-lifecycle/*`、`packages/workflow-engine/src/node-runner.ts`（修改：按 Agent kind 选择执行器）。
  - 接口与数据变化：外部回调接口；新事件 `external.status`。
  - 验证方式：`external-executor.int-spec.ts`（同步、异步、签名伪造、过期、重放、私网产物、幂等重试规则）。
  - 完成证据：待开发
- [ ] DES-004 前端（关联 REQ-001、REQ-005）
  - 实现方案：Agent 配置页类型切换（外部表单：Endpoint、协议、超时、健康检查、计费、凭据写入框）；市场卡片与详情、任务详情显示“外部服务”标识；管理端审核详情展示外部配置。
  - 涉及文件：`apps/web/src/features/agents/*`、`src/features/market/*`、`src/features/admin/*`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/external-agent.spec.ts`（模拟外部服务）。
  - 完成证据：待开发

## 待确认项

1. 凭据加密方案（AES-GCM + 主密钥环境变量，生产建议 KMS）。
2. 协议与计费：同 requirements.md。
