# 06 Agent 创建与管理 — 任务

前置目录：[02](../02-auth-account/task.md)、[04](../04-tool-registry/task.md)、[05](../05-agent-runtime/task.md)（TASK-001、TASK-003、TASK-005）。

- [ ] TASK-001 Agent、版本、工具授权、字典数据模型
  - 关联：REQ-002、REQ-003、REQ-004、REQ-006；DES-001
  - 前置依赖：[04 TASK-001](../04-tool-registry/task.md)（tools 表）
  - 验证：`agents-constraints.int-spec.ts`。
- [ ] TASK-002 配置 schema 与动态校验
  - 关联：REQ-001；DES-002
  - 前置依赖：[05 TASK-001](../05-agent-runtime/task.md)、[05 TASK-003](../05-agent-runtime/task.md)（可与 TASK-001 并行）
  - 验证：`agents-schema.spec.ts`、`agent-config.validator.spec.ts`。
- [ ] TASK-003 草稿 CRUD、复制、删除、列表、详情接口
  - 关联：REQ-002；DES-003
  - 前置依赖：TASK-001、TASK-002
  - 验证：`agents.int-spec.ts`（草稿部分）。
- [ ] TASK-004 发布、版本、审核服务、下架/上架
  - 关联：REQ-003、REQ-004；DES-003
  - 前置依赖：TASK-003
  - 验证：`agents.int-spec.ts`（发布部分）、`agent-review.int-spec.ts`。
- [ ] TASK-005 可运行判定仓储
  - 关联：REQ-005；DES-004
  - 前置依赖：TASK-001、TASK-002
  - 验证：`runnable.int-spec.ts`。
- [ ] TASK-006 字典与内置 Agent 种子
  - 关联：REQ-006；DES-005
  - 前置依赖：TASK-004、TASK-005
  - 验证：`seed.int-spec.ts`。
- [ ] TASK-007 我的 Agent 与 Agent 配置页面
  - 关联：REQ-007；DES-006
  - 前置依赖：TASK-003、TASK-004（接口契约确定后可并行开发）
  - 验证：`e2e/agents.spec.ts`。
