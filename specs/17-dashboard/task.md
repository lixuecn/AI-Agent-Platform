# 17 工作台 Dashboard — 任务

前置目录：[13](../13-job-dispatch/task.md)、[16](../16-acceptance-reviews/task.md)、[10](../10-service-governance/task.md)、[11](../11-pricing-rewards/task.md)。

- [ ] TASK-001 三视图统计接口
  - 关联：REQ-001、REQ-002、REQ-003；DES-001
  - 前置依赖：[13 TASK-009](../13-job-dispatch/task.md)；[10 TASK-003](../10-service-governance/task.md)；[11 TASK-004](../11-pricing-rewards/task.md)
  - 验证：`dashboard.int-spec.ts`。
- [ ] TASK-002 工作台页面
  - 关联：REQ-004；DES-002
  - 前置依赖：TASK-001
  - 验证：`e2e/dashboard.spec.ts`。
