# 30 A2A 协议适配与开发者 SDK（P2） — 任务

前置目录：P0 全部完成，尤其 [05](../05-agent-provider-service/task.md)、[07](../07-agent-registry/task.md)、[09](../09-agent-gateway/task.md)；SDK 的 Webhook 部分依赖 [20](../20-agent-webhooks/task.md)。

- [ ] TASK-001 A2A 适配器与注册支持
  - 关联：REQ-001；DES-001
  - 前置依赖：[09 TASK-002](../09-agent-gateway/task.md)、[07 TASK-003](../07-agent-registry/task.md)
  - 验证：`a2a-adapter.spec.ts`。
- [ ] TASK-002 Provider SDK 与示例
  - 关联：REQ-002；DES-002
  - 前置依赖：[05 TASK-001](../05-agent-provider-service/task.md)；Webhook 部分依赖 [20 TASK-001](../20-agent-webhooks/task.md)
  - 验证：SDK 单测、`pnpm provider:contract`。
