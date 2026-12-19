# 13 管理后台（基础） — 任务

前置目录：[02](../02-auth-account/task.md)、[03](../03-credits/task.md)、[06](../06-agent-management/task.md)、[07](../07-job-execution/task.md)、[10](../10-acceptance-reviews/task.md)（全部完成）。

- [ ] TASK-001 管理模块骨架、脱敏与访问控制测试
  - 关联：REQ-001；DES-001
  - 前置依赖：[02 TASK-006](../02-auth-account/task.md)
  - 验证：`admin-access.int-spec.ts`。
- [ ] TASK-002 用户与 Agent 管理接口
  - 关联：REQ-002、REQ-003；DES-002
  - 前置依赖：TASK-001
  - 验证：`admin-users.int-spec.ts`、`admin-agents.int-spec.ts`。
- [ ] TASK-003 任务/Run 查询与受控重试
  - 关联：REQ-004；DES-003
  - 前置依赖：TASK-001（可与 TASK-002、TASK-004 并行）
  - 验证：`admin-jobs.int-spec.ts`；07 Worker 集成测试回归。
- [ ] TASK-004 积分管理接口
  - 关联：REQ-005；DES-004
  - 前置依赖：TASK-001
  - 验证：`admin-credits.int-spec.ts`。
- [ ] TASK-005 重做申请、告警、审计查询接口
  - 关联：REQ-006、REQ-007、REQ-008；DES-005
  - 前置依赖：TASK-001
  - 验证：`admin-redo.int-spec.ts`、`admin-alerts.int-spec.ts`、`admin-audit.int-spec.ts`。
- [ ] TASK-006 管理端页面
  - 关联：REQ-001–REQ-008；DES-006
  - 前置依赖：TASK-002–TASK-005
  - 验证：`e2e/admin.spec.ts`。
