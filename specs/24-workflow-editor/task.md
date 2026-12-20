# 24 工作流可视化编辑器（P1） — 任务

前置目录：P0 全部完成，尤其 [15](../15-workflow-orchestration/task.md)、[12](../12-market-matching/task.md)。

- [ ] TASK-001 自定义工作流存储、草稿与发布
  - 关联：REQ-001；DES-001
  - 前置依赖：[15 TASK-002](../15-workflow-orchestration/task.md)
  - 验证：`workflows-custom.int-spec.ts`。
- [ ] TASK-002 校验器扩展
  - 关联：REQ-002；DES-002
  - 前置依赖：[15 TASK-001](../15-workflow-orchestration/task.md)
  - 验证：`validate.spec.ts`。
- [ ] TASK-003 Condition 与 Tool 节点
  - 关联：REQ-003.01、REQ-003.02；DES-003
  - 前置依赖：TASK-002；[15 TASK-003](../15-workflow-orchestration/task.md)；[04 TASK-002](../04-tool-registry/task.md)
  - 验证：`nodes.spec.ts`。
- [ ] TASK-004 HumanReview 节点与审批接口
  - 关联：REQ-003.03；DES-003
  - 前置依赖：TASK-003
  - 验证：`human-review.int-spec.ts`。
- [ ] TASK-005 运行版本隔离
  - 关联：REQ-004；DES-001
  - 前置依赖：TASK-001；[15 TASK-004](../15-workflow-orchestration/task.md)
  - 验证：`workflows-custom.int-spec.ts`（运行中发布新版本用例）。
- [ ] TASK-006 编辑器页面与入口
  - 关联：REQ-005；DES-004
  - 前置依赖：TASK-001–TASK-004；[15 TASK-005](../15-workflow-orchestration/task.md)
  - 验证：`e2e/workflow-editor.spec.ts`。
