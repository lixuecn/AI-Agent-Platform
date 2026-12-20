# 18 管理后台（基础） — 任务

前置目录：[06](../06-developer-center/task.md)、[07](../07-agent-registry/task.md)、[13](../13-job-dispatch/task.md)、[16](../16-acceptance-reviews/task.md)、[10](../10-service-governance/task.md)、[11](../11-pricing-rewards/task.md)。

- [ ] TASK-001 权限矩阵与审计拦截
  - 关联：REQ-001；DES-001
  - 前置依赖：[06 TASK-001](../06-developer-center/task.md)
  - 验证：`admin-access.int-spec.ts`。
- [ ] TASK-002 用户、开发者审核与 Agent 审核/禁用
  - 关联：REQ-002、REQ-003；DES-002
  - 前置依赖：TASK-001；[06 TASK-002](../06-developer-center/task.md)；[07 TASK-003](../07-agent-registry/task.md)
  - 验证：`admin-review.int-spec.ts`。
- [ ] TASK-003 执行查询、受控取消、未知结果核对与健康总览
  - 关联：REQ-004、REQ-005；DES-003
  - 前置依赖：TASK-001；[13 TASK-008](../13-job-dispatch/task.md)；[10 TASK-001](../10-service-governance/task.md)
  - 验证：`admin-runs.int-spec.ts`、`admin-reconcile.int-spec.ts`。
- [ ] TASK-004 积分、人工处理、举报、告警与审计查询
  - 关联：REQ-006、REQ-007、REQ-008；DES-004
  - 前置依赖：TASK-001；[16 TASK-003](../16-acceptance-reviews/task.md)、[16 TASK-005](../16-acceptance-reviews/task.md)；[11 TASK-004](../11-pricing-rewards/task.md)
  - 验证：`admin-ops.int-spec.ts`。
- [ ] TASK-005 管理端页面
  - 关联：全部 REQ；DES-005
  - 前置依赖：TASK-002、TASK-003、TASK-004（接口契约确定后可并行）
  - 验证：`e2e/admin.spec.ts`。
