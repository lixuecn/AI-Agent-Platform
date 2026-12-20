# 21 熔断与受控故障切换（P1） — 任务

前置目录：P0 全部完成（重点 [13](../13-job-dispatch/task.md)、[15](../15-workflow-orchestration/task.md)、[12](../12-market-matching/task.md)、[10](../10-service-governance/task.md)）。

- [ ] TASK-001 熔断器与匹配排除
  - 关联：REQ-001；DES-001
  - 前置依赖：[10 TASK-003](../10-service-governance/task.md)；[12 TASK-002](../12-market-matching/task.md)
  - 验证：`breaker.spec.ts`、`breaker.int-spec.ts`。
- [ ] TASK-002 故障切换、切换确认接口与页面
  - 关联：REQ-002、REQ-003；DES-002
  - 前置依赖：TASK-001；[15 TASK-003](../15-workflow-orchestration/task.md)
  - 验证：`failover.int-spec.ts`、`e2e/failover.spec.ts`。
