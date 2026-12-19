# 23 管理后台增强（P1） — 任务

前置目录：[13](../13-admin-console/task.md)、[14](../14-deployment-delivery/task.md)（TASK-002 Nginx）。

- [ ] TASK-001 模型可用性覆盖层
  - 关联：REQ-001；DES-001
  - 前置依赖：[13 TASK-001](../13-admin-console/task.md)
  - 验证：`admin-models.int-spec.ts`。
- [ ] TASK-002 价格版本管理
  - 关联：REQ-002；DES-002
  - 前置依赖：TASK-001（复用缓存失效机制）
  - 验证：`admin-pricing.int-spec.ts`。
- [ ] TASK-003 Bull Board 与管理权限提升
  - 关联：REQ-003；DES-003
  - 前置依赖：[13 TASK-001](../13-admin-console/task.md)；[14 TASK-002](../14-deployment-delivery/task.md)（可与 TASK-001 并行）
  - 验证：`queues-ui.int-spec.ts`。
- [ ] TASK-004 违规记录
  - 关联：REQ-004；DES-004
  - 前置依赖：[13 TASK-002](../13-admin-console/task.md)（可并行）
  - 验证：`admin-violations.int-spec.ts`。
- [ ] TASK-005 字典维护与管理端页面 E2E
  - 关联：REQ-005；DES-005
  - 前置依赖：TASK-001–TASK-004
  - 验证：`admin-dictionaries.int-spec.ts`、`e2e/admin-ops.spec.ts`。
