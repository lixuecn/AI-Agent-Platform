# 16 质量评估与有限反馈循环（P1） — 任务

前置目录：[10](../10-acceptance-reviews/task.md)、[15](../15-workflow-editor/task.md)（TASK-002、TASK-003、TASK-005）。

- [ ] TASK-001 评估数据模型与程序校验
  - 关联：REQ-001；DES-001
  - 前置依赖：[10 TASK-001](../10-acceptance-reviews/task.md)
  - 验证：`checks.spec.ts`。
- [ ] TASK-002 评估阶段、内置评估 Agent、报告展示
  - 关联：REQ-002、REQ-003；DES-002
  - 前置依赖：TASK-001
  - 验证：`evaluation.int-spec.ts`、`e2e/quality-report.spec.ts`。
- [ ] TASK-003 评审循环节点（引擎 + 编辑器）
  - 关联：REQ-004；DES-003
  - 前置依赖：[15 TASK-003](../15-workflow-editor/task.md)、[15 TASK-005](../15-workflow-editor/task.md)（可与 TASK-002 并行）
  - 验证：`review-loop.int-spec.ts`。
- [ ] TASK-004 重做预算上限
  - 关联：REQ-005；DES-004
  - 前置依赖：[10 TASK-003](../10-acceptance-reviews/task.md)
  - 验证：`redo-resolution.int-spec.ts`。
