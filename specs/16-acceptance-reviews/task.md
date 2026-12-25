# 16 成果验收、结算与评价 — 任务

前置目录：[13](../13-job-dispatch/task.md)、[11](../11-pricing-rewards/task.md)；部分交付依赖 [15](../15-workflow-orchestration/task.md)。

- [x] TASK-001 验收通过与结算（单节点）
  - 关联：REQ-001；DES-001
  - 前置依赖：[13 TASK-006](../13-job-dispatch/task.md)；[11 TASK-003](../11-pricing-rewards/task.md)
  - 验证：`acceptance.int-spec.ts`（单节点用例）。
  - 证据（2026-12-22）：`apps/api/test/acceptance.int-spec.ts` 6/6、`acceptance-cr.int-spec.ts` 14/14（含 B-01/B-02 并发、B-03 绑定执行与金额、R2-S01 幂等状态）通过。
  - [x] TASK-001.01 承接 [11 TASK-004.02](../11-pricing-rewards/task.md)：对账增加两项检查——SETTLED 冻结的消费额 = 已交付报价项 + 平台费；COMPLETED Job 的每个已交付项恰有一条奖励（free 除外）。差异进入 18 的告警列表。验证：`reconcile-v2.int-spec.ts`，人为删除一条奖励流水后能报告差异。证据：`reconcile-v2.int-spec.ts` 4/4（删除奖励 → REWARD_MISSING、金额/明细篡改、零金额 RELEASED 冻结）通过。
  - [x] TASK-001.02 承接 11：为奖励流水的 `job_id` / `quote_item_id` / `invocation_id` 补外键（`NOT VALID`，不回溯历史行）。证据：迁移 `20261226080000_acceptance_reviews`；`reconcile-v2.int-spec.ts` 外键用例通过。
  - 完成后同步勾选 11 的 TASK-004 和 DES-004。（已同步）
- [x] TASK-002 部分交付结算
  - 关联：REQ-002；DES-001
  - 前置依赖：TASK-001；[15 TASK-003](../15-workflow-orchestration/task.md)
  - 验证：`acceptance.int-spec.ts`（工作流部分交付用例）。
  - 证据：`acceptance.int-spec.ts` 部分交付用例、`acceptance-cr.int-spec.ts` S-02（30 / 3 / 33 / 467 独立断言、部分成功后取消）通过。
- [x] TASK-003 拒绝、重做与人工处理服务
  - 关联：REQ-003；DES-002
  - 前置依赖：TASK-001
  - 验证：`redo.int-spec.ts`。
  - 证据：`redo.int-spec.ts` 7/7、`acceptance-cr.int-spec.ts` I-01/I-02/I-03 通过。
- [x] TASK-004 待验收提醒与超期转人工
  - 关联：REQ-004；DES-003
  - 前置依赖：TASK-003
  - 验证：`review-reminder.int-spec.ts`。
  - 证据：`apps/worker/test/review-reminder.int-spec.ts` 5/5（含 I-04 `reviewing_at` 回填迁移）通过。
- [x] TASK-005 评价与评分统计
  - 关联：REQ-005、REQ-006；DES-004
  - 前置依赖：TASK-001
  - 验证：`ratings.int-spec.ts`。
  - 证据：`ratings.int-spec.ts` 7/7、`marketplace.int-spec.ts`、`matching.spec.ts`（评分 2/3、成功率 4/5 边界）、`acceptance-cr.int-spec.ts` I-06 / R2-I01 游标与统计版本通过。
- [x] TASK-006 验收与评价页面
  - 关联：REQ-007；DES-005
  - 前置依赖：TASK-003、TASK-005；[14 TASK-003](../14-realtime-artifacts/task.md)
  - 验证：`e2e/acceptance.spec.ts`。
  - 证据：`apps/web/e2e/acceptance.spec.ts` 2/2（`pnpm test:e2e` 49 通过）、`apps/web/test/acceptance-panel.spec.tsx` 16/16（确认框快照、与任务详情同步、慢请求收敛、处理单变化）通过。

## 验收记录

- Codex CR 共 5 轮（第 3 轮起经用户授权）：第 1 轮 13 项、第 2 轮 6 项、第 3 轮 4 项、第 4 轮 4 项均已修复；第 5 轮通过（0 严重、0 一般），唯一建议 R5-S01（慢请求测试不能证明详情由同步刷新发起）已修复：测试关闭挂载自动请求，删除详情刷新时该用例失败。详见 design.md “CR 记录”。
- 最终验证（2026-12-22）：`pnpm typecheck` 17/17、`pnpm lint` 17/17；`pnpm test` 全部通过（contracts 71、database 129、workflow-engine 20、agent-runtime 13 + 8 跳过、web 64、tools 136、agent-gateway 96、service-governance 22、worker 115、api 326）；`pnpm test:e2e` 49 通过（第 4 轮修复后，此后只改了测试）；`pnpm test:provider` 46/46（第 2 轮，示例服务未改动）。
- 已知遗留：前端时序问题以组件测试模拟请求先后，未做真实浏览器慢网测试；人工处理只有服务接口，管理界面在 18。

## 后续事项（来自其他目录）

- [ ] **取消后的部分交付（可见性为临时假设，待产品确认后关闭）**。有依据的部分：取消后才收到的结果不计费、不发奖励（18 S-02 回归）；取消前已成功的子节点保留部分验收和结算（FR-14、本目录 REQ-002）。临时假设部分（2026-12-24 用户同意）：未交付正文只作内部记录、用户不可读、不进入验收——与 [13](../13-job-dispatch/task.md) 同一条后续事项一并确认。来源为 [18](../18-admin-console/task.md) 的后续事项，19 CR A-I03 指出缺少需求依据。
