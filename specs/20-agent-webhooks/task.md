# 20 Agent 签名回调与外部流事件（P1） — 任务

前置目录：P0 全部完成（重点 [13](../13-job-dispatch/task.md)、[08](../08-agent-verification-credentials/task.md)、[09](../09-agent-gateway/task.md)）。

- [ ] TASK-001 回调密钥生成与轮换
  - 关联：REQ-001；DES-001
  - 前置依赖：[08 TASK-001](../08-agent-verification-credentials/task.md)
  - 验证：`webhook-secrets.int-spec.ts`。
- [ ] TASK-002 接收端点、验签与 Inbox 处理
  - 关联：REQ-002、REQ-003；DES-002
  - 前置依赖：TASK-001；[13 TASK-007](../13-job-dispatch/task.md)
  - 验证：`webhooks.int-spec.ts`。
- [ ] TASK-003 流式片段与远程取消
  - 关联：REQ-004、REQ-005；DES-003
  - 前置依赖：TASK-002；[13 TASK-008](../13-job-dispatch/task.md)
  - 验证：`delta-buffer.spec.ts`、`cancel-remote.int-spec.ts`。
