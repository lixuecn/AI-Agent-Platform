# 11 服务报价、平台费与贡献奖励 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 积分现状：`packages/database/src/repositories/credits.ts` 提供 hold/settle/release/adjust/reverse/reconcile；流水追加且有 `forbid_mutation` 触发器；幂等用 `ON CONFLICT DO NOTHING` / `createMany({skipDuplicates})` 预占业务键（来源：03 实现与 [[pitfall-credits]] 记忆）。
- 现有模型：`CreditAccount`、`CreditHold`、`CreditLedger`、`PriceVersion`（Token/工具单价表）、`UsageRecord`（来源：`schema.prisma`）。
- 错误：`CreditsError` 与 API 异常过滤器映射（来源：`packages/database/src/errors.ts`）。
- 测试命令：`pnpm test`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 价格版本与平台费规则（关联 REQ-001、REQ-002）
  - 实现方案：`AgentPricing(id, agentId, version, mode FREE/FIXED, credits, createdAt)`，唯一 `(agentId, version)`，`forbid_mutation` 触发器；`PlatformFeeRule(version PK, rateBps, minCredits, effectiveFrom)` 追加型；`packages/database/src/repositories/pricing.ts`：`createPriceVersion`、`currentFeeRule`、`quote(items)` 纯计算（BigInt 安全整数）。
  - 涉及文件：`schema.prisma`、迁移、`repositories/pricing.ts`、`packages/contracts/src/pricing.ts`（修改，新增报价类型）、`prisma/seed.ts`（默认费率）。
  - 接口与数据变化：新增 `agent_pricing`、`platform_fee_rules` 表。
  - 验证方式：`pricing.spec.ts`（PRD 示例）、`pricing.int-spec.ts`（不可修改）。
  - 完成证据：待开发
- [ ] DES-002 冻结扩展与部分结算（关联 REQ-003）
  - 实现方案：`CreditHold` 增加 `jobId?`、`runId?`、`quoteId?`、`finalAmount?`；`settleItems` 复用 03 的事务与幂等模式（先 `ON CONFLICT DO NOTHING` 预占 businessKey，再条件更新 hold `WHERE status='HELD'`），写 SETTLE/RELEASE 流水；保留 03 原 `settle(holdId, amount)` 作为内部调用路径。
  - 涉及文件：`repositories/credits.ts`（修改）、迁移。
  - 接口与数据变化：credit_holds 增列。
  - 验证方式：`credits-settle-items.int-spec.ts`（全部/部分交付、并发、非负）；03 原有测试全部通过。
  - 完成证据：待开发
- [ ] DES-003 贡献奖励（关联 REQ-004）
  - 实现方案：`DeveloperRewardAccount(developerId PK, balance)`、`DeveloperRewardLedger`（追加 + 触发器、businessKey 唯一）；`grantRewards(tx, items)` 在验收结算同一事务内调用；`reverseReward`；`RewardsController` `/developer/rewards`；页面 `/developer/rewards`。
  - 涉及文件：`repositories/rewards.ts`、`apps/api/src/rewards/*`、`apps/web/src/pages/developer/rewards/*`（新增）、迁移。
  - 接口与数据变化：新增 2 张表与 1 个接口。
  - 验证方式：`rewards.int-spec.ts`、`e2e/developer-rewards.spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 对账扩展（关联 REQ-005）
  - 实现方案：`reconcile` 增加奖励与 Job 一致性检查（依赖 13 的 quotes/quote_items 与 Job 终态，通过 SQL 视图或查询实现），输出差异类型。
  - 涉及文件：`repositories/credits.ts` 或 `repositories/reconcile.ts`（修改/新增）。
  - 接口与数据变化：对账结果增加差异类型。
  - 验证方式：`reconcile-v2.int-spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
