# 10 成果验收、评价与信用统计 — 任务

前置目录：[07](../07-job-execution/task.md)、[09](../09-workflow-templates/task.md)（全部完成）。

- [ ] TASK-001 数据模型（reviews、redo_requests、agent_stats、jobs/runs 新列）
  - 关联：REQ-002、REQ-003、REQ-004；DES-001、DES-005
  - 前置依赖：[07 TASK-001](../07-job-execution/task.md)
  - 验证：`reviews-constraints.int-spec.ts`。
- [ ] TASK-002 验收接口（通过、不通过）
  - 关联：REQ-001、REQ-002.01、REQ-002.02；DES-002
  - 前置依赖：TASK-001
  - 验证：`acceptance.int-spec.ts`。
- [ ] TASK-003 重做处理服务（含抽取 `createRunForJob`）
  - 关联：REQ-002.03；DES-003
  - 前置依赖：TASK-002
  - 验证：`redo-resolution.int-spec.ts`；07 `jobs-retry.int-spec.ts` 回归。
- [ ] TASK-004 评分与公开评价查询
  - 关联：REQ-003；DES-004
  - 前置依赖：TASK-001（可与 TASK-002 并行）
  - 验证：`rating.int-spec.ts`。
- [ ] TASK-005 取消来源记录与信用统计刷新
  - 关联：REQ-004；DES-005
  - 前置依赖：TASK-001
  - 验证：`agent-stats.int-spec.ts`；07 `cancel.int-spec.ts` 回归。
- [ ] TASK-006 验收与评价面板
  - 关联：REQ-002.04、REQ-005；DES-006
  - 前置依赖：TASK-002、TASK-004
  - 验证：`e2e/acceptance.spec.ts`。
