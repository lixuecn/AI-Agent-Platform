# 11 服务报价、平台费与贡献奖励 — 任务

前置目录：[03-credits](../03-credits/task.md)（已完成）、[07-agent-registry](../07-agent-registry/task.md)（TASK-001）。

本目录分两个阶段交付：

- 阶段 1：TASK-001、TASK-002、TASK-003、TASK-004（奖励余额对账部分）。
- 阶段 2：TASK-004 的 Job / 报价项一致性检查，以及奖励流水 `job_id` / `quote_item_id` / `invocation_id` 外键。
  - `credit_holds.job_id` / `quote_id` 外键已随 13 补上（迁移 `20261221080000_jobs_dispatch`）。
  - 其余部分移交 [16 TASK-001](../16-acceptance-reviews/task.md)：13 不产生结算与奖励，16 的验收结算才是这些数据的首个写入方。

- [x] TASK-001 价格版本、平台费规则与报价计算
  - 关联：REQ-001、REQ-002；DES-001
  - 前置依赖：[07 TASK-001](../07-agent-registry/task.md)
  - 验证：`service-pricing.spec.ts`、`pricing.int-spec.ts`、`registry-lifecycle.int-spec.ts`。
  - 改动：
    - 新增 `packages/contracts/src/service-pricing.ts`、`packages/database/src/repositories/pricing.ts`、迁移 `20261221060000_pricing_rewards`；
    - 修改 `packages/contracts/src/registry.ts`（报价上限 100000）、`schema.prisma`、`apps/api/src/registry/registry.service.ts`（审核通过时创建价格版本）。
  - 结果：contracts 7 项、数据库 7 项通过；07 审核通过用例断言价格版本已冻结。
- [x] TASK-002 冻结扩展与按报价项部分结算
  - 关联：REQ-003；DES-002
  - 前置依赖：[03 TASK-002](../03-credits/task.md)（可与 TASK-001 并行）
  - 验证：`credits-settle-items.int-spec.ts`；03 原有测试全部通过。
  - 改动：`packages/database/src/repositories/credits.ts`（`settleItems`、`lockHold`/`finalizeLocked`、hold 关联幂等）、新增 `repositories/ids.ts`。
  - 结果：9 项通过（含 AT-24、AT-25 并发与非负），03 原有积分测试全部通过。
- [x] TASK-003 贡献奖励账簿、接口与页面
  - 关联：REQ-004；DES-003
  - 前置依赖：TASK-002；[06 TASK-002](../06-developer-center/task.md)
  - 验证：`rewards.int-spec.ts`、`rewards-api.int-spec.ts`、`e2e/developer-rewards.spec.ts`。
  - 改动：
    - 新增 `packages/database/src/repositories/rewards.ts`、`apps/api/src/rewards/*`、`apps/web/src/features/rewards/api.ts`、`apps/web/src/pages/developer/Rewards.tsx`、对应测试；
    - 修改 `apps/api/src/app.module.ts`、`apps/web/src/{navigation,router}.tsx`、`apps/web/src/features/credits/api.ts`。
  - 结果：数据库 10 项、接口 3 项、E2E 1 项通过。
- [x] TASK-004 对账扩展
  - 关联：REQ-005；DES-004
  - 前置依赖：TASK-003；[13 TASK-001](../13-job-dispatch/task.md)（quotes 表，已完成）；[16 TASK-001](../16-acceptance-reviews/task.md)（结算与发奖写入）
  - 验证：`rewards.int-spec.ts`（REQ-005 用例）；TASK-004.02 由 16 补 `reconcile-v2.int-spec.ts`。
  - [x] TASK-004.01 奖励账户余额 = 流水之和（`reconcileRewards`）：人为制造差异后能报告。
  - [x] TASK-004.02 SETTLED 冻结与报价项、COMPLETED Job 与奖励的一致性检查（移交 [16 TASK-001](../16-acceptance-reviews/task.md)）。2026-12-22 由 16 完成：`acceptance.reconcileSettlements` 独立计算应收额与明细、核对奖励恰一条，奖励流水 `job_id` / `quote_item_id` / `invocation_id` 外键（NOT VALID）；`apps/api/test/reconcile-v2.int-spec.ts` 4/4 通过。

## 测试记录（2026-12-20）

- `pnpm typecheck`：16/16 通过；`pnpm lint`：通过。
- `pnpm test`：全部通过。
  - contracts 57、database 116、tools 136、web 36、agent-gateway 95；
  - service-governance 22、worker 7、api 212；
  - agent-runtime 11 通过、8 跳过。
- `pnpm test:e2e`：37 项通过。
- `pnpm test:provider`：46 项通过。
- 迁移升级路径在临时数据库上验证：07 时期报价 500000 的历史版本回填后保留原价并关联价格版本，新版本超过 100000 被拒绝。

## CR 记录

- 第 1 轮（Codex）提出 6 项，全部确认并修复：
  1. 大小写不同的同一报价项可重复发奖 → UUID 规范化 + 部分唯一索引；
  2. 同一开发者多项逆序并发可能死锁 → 按 (开发者, 报价项) 全序；
  3. 冻结幂等未比较报价关联 → 比较 jobId / runId / quoteId；
  4. 固定报价上限是需求的 10 倍 → 改为 100000；
  5. 冲正原因原文暴露给开发者 → 原因码与内部说明分离；
  6. 奖励余额 32 位可能溢出 → BIGINT。

  每项都补了回归测试。

- 第 2 轮（Codex，最后一轮）：确认第 3、5、6 项已修复；另提 4 项，全部确认并修复：
  1. 07 时期合法的高价历史版本会让上限约束阻断迁移 → CHECK 改为 `NOT VALID`，历史价格保留，只约束新写入；
  2. 旧格式（大写）业务键的发放在规范化后找不到 → 重放与冲正按“报价项 + GRANT”定位；
  3. 已冲正的重复发放仍会阻止建部分唯一索引 → 加固内容合并进 `20261221060000_pricing_rewards`，表与约束同时建立，不存在修复前的奖励数据；
  4. 部分重叠批次仍可能死锁 → 写流水前按开发者 ID 顺序锁定账户。

  新增部分重叠并发测试（去掉账户预锁时失败）、旧格式业务键测试、NOT VALID 断言与升级路径验证，全量门禁重新通过。
