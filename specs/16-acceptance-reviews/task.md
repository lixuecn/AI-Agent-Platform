# 16 成果验收、结算与评价 — 任务

前置目录：[13](../13-job-dispatch/task.md)、[11](../11-pricing-rewards/task.md)；部分交付依赖 [15](../15-workflow-orchestration/task.md)。

- [ ] TASK-001 验收通过与结算（单节点）
  - 关联：REQ-001；DES-001
  - 前置依赖：[13 TASK-006](../13-job-dispatch/task.md)；[11 TASK-003](../11-pricing-rewards/task.md)
  - 验证：`acceptance.int-spec.ts`（单节点用例）。
  - [ ] TASK-001.01 承接 [11 TASK-004.02](../11-pricing-rewards/task.md)：对账增加两项检查——SETTLED 冻结的消费额 = 已交付报价项 + 平台费；COMPLETED Job 的每个已交付项恰有一条奖励（free 除外）。差异进入 18 的告警列表。验证：`reconcile-v2.int-spec.ts`，人为删除一条奖励流水后能报告差异。
  - [ ] TASK-001.02 承接 11：为奖励流水的 `job_id` / `quote_item_id` / `invocation_id` 补外键（`NOT VALID`，不回溯历史行）。
  - 完成后同步勾选 11 的 TASK-004 和 DES-004。
- [ ] TASK-002 部分交付结算
  - 关联：REQ-002；DES-001
  - 前置依赖：TASK-001；[15 TASK-003](../15-workflow-orchestration/task.md)
  - 验证：`acceptance.int-spec.ts`（工作流部分交付用例）。
- [ ] TASK-003 拒绝、重做与人工处理服务
  - 关联：REQ-003；DES-002
  - 前置依赖：TASK-001
  - 验证：`redo.int-spec.ts`。
- [ ] TASK-004 待验收提醒与超期转人工
  - 关联：REQ-004；DES-003
  - 前置依赖：TASK-003
  - 验证：`review-reminder.int-spec.ts`。
- [ ] TASK-005 评价与评分统计
  - 关联：REQ-005、REQ-006；DES-004
  - 前置依赖：TASK-001
  - 验证：`ratings.int-spec.ts`。
- [ ] TASK-006 验收与评价页面
  - 关联：REQ-007；DES-005
  - 前置依赖：TASK-003、TASK-005；[14 TASK-003](../14-realtime-artifacts/task.md)
  - 验证：`e2e/acceptance.spec.ts`。
