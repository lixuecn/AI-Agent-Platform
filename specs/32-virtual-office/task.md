# 32 像素虚拟办公室（P2） — 任务

前置目录：[14](../14-realtime-artifacts/task.md)、[15](../15-workflow-orchestration/task.md)；等待确认状态来自 [21](../21-circuit-breaker-failover/task.md)、[22](../22-manual-assignment/task.md)。

- [ ] TASK-001 办公室状态接口与状态映射
  - 关联：REQ-001；DES-001
  - 前置依赖：[14 TASK-002](../14-realtime-artifacts/task.md)；[15 TASK-003](../15-workflow-orchestration/task.md)
  - 验证：`office-state.int-spec.ts`、`map-status.spec.ts`。
- [ ] TASK-002 场景与动画
  - 关联：REQ-002；DES-002
  - 前置依赖：TASK-001
  - 验证：`office-scene.spec.ts`。
- [ ] TASK-003 详情与列表视图
  - 关联：REQ-003；DES-003
  - 前置依赖：TASK-002
  - 验证：`e2e/office.spec.ts`。
