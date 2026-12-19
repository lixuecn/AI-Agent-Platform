# 12 工作台 Dashboard — 任务

前置目录：[03](../03-credits/task.md)、[06](../06-agent-management/task.md)、[07](../07-job-execution/task.md)、[10 TASK-005](../10-acceptance-reviews/task.md)。

- [ ] TASK-001 统计接口与索引
  - 关联：REQ-001；DES-001
  - 前置依赖：[10 TASK-005](../10-acceptance-reviews/task.md)（cancel_source）
  - 验证：`dashboard.int-spec.ts`。
- [ ] TASK-002 工作台页面与列表页 URL 筛选
  - 关联：REQ-002；DES-002
  - 前置依赖：TASK-001
  - 验证：`e2e/dashboard.spec.ts`。
