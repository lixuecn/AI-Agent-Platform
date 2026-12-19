# 22 完整数据看板（P1） — 任务

前置目录：[12](../12-dashboard/task.md)、[13](../13-admin-console/task.md)。

- [ ] TASK-001 分析接口与索引
  - 关联：REQ-001；DES-001
  - 前置依赖：[12 TASK-001](../12-dashboard/task.md)
  - 验证：`analytics.int-spec.ts`。
- [ ] TASK-002 队列负载接口
  - 关联：REQ-002；DES-002
  - 前置依赖：[13 TASK-001](../13-admin-console/task.md)（可与 TASK-001 并行）
  - 验证：`admin-analytics.int-spec.ts`。
- [ ] TASK-003 分析页面
  - 关联：REQ-003；DES-003
  - 前置依赖：TASK-001、TASK-002
  - 验证：`e2e/analytics.spec.ts`。
