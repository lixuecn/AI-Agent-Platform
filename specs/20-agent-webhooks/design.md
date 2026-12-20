# 20 Agent 签名回调与外部流事件（P1） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 凭据加密：08 `CredentialsCrypto`（来源：08 设计）。
- 原始请求体：NestJS 需开启 `rawBody`（`NestFactory.create(..., { rawBody: true })`）以验签（来源：NestJS 文档，实施时验证 Nest 12 行为）。
- 状态机与事件：13 Invocation 状态机、`appendRunEvent`；09 适配器（取消调用）（来源：13/09 设计）。
- 测试命令：`pnpm test`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 回调密钥（关联 REQ-001）
  - 实现方案：`AgentWebhookSecret(agentId, version, ciphertext..., validUntil?)`；生成与轮换接口；验签时取有效版本集合。
  - 涉及文件：`apps/api/src/webhooks/secrets.*`（新增）、schema。
  - 接口与数据变化：`POST /developer/agents/:id/webhook-secret`。
  - 验证方式：`webhook-secrets.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 接收端点与 Inbox（关联 REQ-002、REQ-003）
  - 实现方案：`WebhooksController`（`@Public`，rawBody，限流）；`WebhookEvent(agentId, eventId, invocationId, seq, payloadDigest, payload, status RECEIVED/PROCESSED/CONFLICT, receivedAt)`；Outbox → `agent-webhook` 处理 Worker → 13 终态处理函数（与轮询共用）。
  - 涉及文件：`apps/api/src/webhooks/*`、`apps/worker/src/queues/agent-webhook.ts`（新增）。
  - 接口与数据变化：`POST /webhooks/agent/:agentId`；`webhook_events` 表。
  - 验证方式：`webhooks.int-spec.ts`（伪造、超窗、重复、乱序、冲突）。
  - 完成证据：待开发
- [ ] DES-003 流式片段与取消（关联 REQ-004、REQ-005）
  - 实现方案：delta 合并缓冲（Redis 按 Invocation 累积，定时刷写事件）；09 适配器新增 `cancel`；13 取消流程调用。
  - 涉及文件：`apps/worker/src/execution/delta-buffer.ts`、`packages/agent-gateway/src/adapters/marketplace-http-v1.ts`（修改）。
  - 接口与数据变化：新增事件类型 `message.delta`。
  - 验证方式：`delta-buffer.spec.ts`、`cancel-remote.int-spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
