# 15 工作流可视化编辑器（P1） — 任务

前置目录：P0 全部完成，尤其 [09](../09-workflow-templates/task.md)、[11](../11-agent-market-matching/task.md)。

- [ ] TASK-001 工作流管理接口（CRUD、乐观锁、校验、发布、调试、归档）
  - 关联：REQ-001；DES-001
  - 前置依赖：[09 TASK-004](../09-workflow-templates/task.md)
  - 验证：`workflows-editor-api.int-spec.ts`。
- [ ] TASK-002 节点类型与校验规则扩展
  - 关联：REQ-003、REQ-004；DES-002
  - 前置依赖：[09 TASK-001](../09-workflow-templates/task.md)（可与 TASK-001 并行）
  - 验证：`validate-advanced.spec.ts`、`conditions.spec.ts`。
- [ ] TASK-003 引擎扩展：条件路由与工具节点
  - 关联：REQ-003.01、REQ-003.02；DES-003
  - 前置依赖：TASK-002
  - 验证：`executor-advanced.int-spec.ts`（条件、汇聚、工具节点用例）。
- [ ] TASK-004 引擎扩展：人工审核暂停与恢复
  - 关联：REQ-003.03；DES-003
  - 前置依赖：TASK-003；状态机扩展经用户确认（待确认 1）
  - 验证：`executor-advanced.int-spec.ts`（人工审核用例）。
- [ ] TASK-005 编辑器前端与“添加到工作流”
  - 关联：REQ-002、REQ-005；DES-004
  - 前置依赖：TASK-001、TASK-002
  - 验证：`history.spec.ts`、`e2e/workflow-editor.spec.ts`。
- [ ] TASK-006 人工审核前端
  - 关联：REQ-003.03；DES-005
  - 前置依赖：TASK-004
  - 验证：`e2e/human-review.spec.ts`。
