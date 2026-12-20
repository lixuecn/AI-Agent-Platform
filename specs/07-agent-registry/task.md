# 07 Agent Registry：注册、版本与发布 — 任务

前置目录：[05-agent-provider-service](../05-agent-provider-service/task.md)（TASK-001）、[06-developer-center](../06-developer-center/task.md)。

- [ ] TASK-001 数据模型、冻结约束与能力字典种子
  - 关联：REQ-001、REQ-004；DES-001
  - 前置依赖：[06 TASK-001](../06-developer-center/task.md)
  - 验证：`registry-constraints.int-spec.ts`。
- [ ] TASK-002 草稿 Schema 与受限 JSON Schema 校验
  - 关联：REQ-002；DES-002
  - 前置依赖：[05 TASK-001](../05-agent-provider-service/task.md)（可与 TASK-001 并行）
  - 验证：`agent-draft.spec.ts`、`schema-guard.spec.ts`。
- [ ] TASK-003 状态机、提交审核、审核/驳回、暂停/恢复/禁用
  - 关联：REQ-003、REQ-004、REQ-005；DES-003
  - 前置依赖：TASK-001、TASK-002；价格版本生成依赖 [11 TASK-001](../11-pricing-rewards/task.md)（未完成时以端口桩实现，11 完成后接入并补测）
  - 验证：`registry-lifecycle.int-spec.ts`。
- [ ] TASK-004 可执行判定
  - 关联：REQ-006；DES-004
  - 前置依赖：TASK-001
  - 验证：`executable-version.int-spec.ts`。
- [ ] TASK-005 开发者接口与页面
  - 关联：REQ-002.04、REQ-007；DES-005
  - 前置依赖：TASK-003
  - 验证：`registry-api.int-spec.ts`、`e2e/developer-agents.spec.ts`。
