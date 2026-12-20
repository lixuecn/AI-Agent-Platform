# 22 手动邀请与开发者接单（P1） — 任务

前置目录：P0 全部完成；[21](../21-circuit-breaker-failover/task.md)（替换规则）。

- [ ] TASK-001 邀请、接受、拒绝与超时
  - 关联：REQ-001、REQ-002；DES-001
  - 前置依赖：[13 TASK-004](../13-job-dispatch/task.md)；[15 TASK-003](../15-workflow-orchestration/task.md)
  - 验证：`assignments.int-spec.ts`。
- [ ] TASK-002 拒绝或超时后的替换
  - 关联：REQ-003；DES-002
  - 前置依赖：TASK-001；[21 TASK-002](../21-circuit-breaker-failover/task.md)
  - 验证：`assignment-replace.int-spec.ts`。
- [ ] TASK-003 开发者邀请页面
  - 关联：REQ-004；DES-003
  - 前置依赖：TASK-001
  - 验证：`e2e/developer-assignments.spec.ts`。
