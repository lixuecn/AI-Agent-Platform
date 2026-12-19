# 26 像素风虚拟办公室（P2） — 任务

前置目录：[08](../08-realtime-events-artifacts/task.md)、[09](../09-workflow-templates/task.md)、[15 TASK-004](../15-workflow-editor/task.md)（WAITING 状态）。

- [ ] TASK-001 办公室状态聚合、快照与 SSE 推送
  - 关联：REQ-001、REQ-002、REQ-004；DES-001
  - 前置依赖：[08 TASK-001](../08-realtime-events-artifacts/task.md)
  - 验证：`office.int-spec.ts`。
- [ ] TASK-002 角色详情接口
  - 关联：REQ-003；DES-003
  - 前置依赖：TASK-001
  - 验证：`office-detail.int-spec.ts`。
- [ ] TASK-003 Phaser 场景、动画映射、减少动画与可访问列表
  - 关联：REQ-001、REQ-002、REQ-004；DES-002
  - 前置依赖：TASK-001；美术素材确认（未确认时使用占位图）
  - 验证：`status-animations.spec.ts`、`e2e/office.spec.ts`。
