# 17 争议中心（P1） — 任务

前置目录：[10](../10-acceptance-reviews/task.md)、[13](../13-admin-console/task.md)。

- [ ] TASK-001 争议数据模型
  - 关联：REQ-001、REQ-003；DES-001
  - 前置依赖：[10 TASK-001](../10-acceptance-reviews/task.md)
  - 验证：`disputes-constraints.int-spec.ts`。
- [ ] TASK-002 用户端争议接口
  - 关联：REQ-001、REQ-002；DES-002
  - 前置依赖：TASK-001
  - 验证：`disputes.int-spec.ts`。
- [ ] TASK-003 管理端处理接口
  - 关联：REQ-003；DES-003
  - 前置依赖：TASK-001；[13 TASK-001](../13-admin-console/task.md)（可与 TASK-002 并行）
  - 验证：`dispute-resolution.int-spec.ts`。
- [ ] TASK-004 用户端与管理端页面
  - 关联：REQ-004；DES-004
  - 前置依赖：TASK-002、TASK-003
  - 验证：`e2e/disputes.spec.ts`。
