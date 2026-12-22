# 11 服务报价、平台费与贡献奖励 — 设计

## 技术背景

- Monorepo：pnpm 10 + Turborepo，包名 `@agent-studio/*`，Node ≥ 22、TypeScript 6（来源：`AGENTS.md`「技术栈」）。
- 后端 NestJS 12（ESM，导入带 `.js`）、Prisma 7 + `@prisma/adapter-pg` + PostgreSQL 16；前端 React 19 + antd 6 + TanStack Query 5；跨端契约用 Zod 4，放在 `packages/contracts`（来源：`AGENTS.md`「技术栈」「目录结构」）。
- 包通过 `dist` 被 api、web 引用，改动后需先运行 `pnpm turbo build --filter='./packages/*'`（来源：`AGENTS.md`「目录结构」、[07 design](../07-agent-registry/design.md)）。
- 积分现状（03）：
  - `packages/database/src/repositories/credits.ts` 提供 hold / settle / release / adjust / reverse / reconcile；
  - 流水为追加型，由 `forbid_mutation` 触发器保护；
  - 幂等做法是先用 `ON CONFLICT DO NOTHING` 或 `createMany({ skipDuplicates })` 占住业务键；
  - 领域错误是 `CreditsError`，api 在 `all-exceptions.filter.ts` 中映射为统一错误码。

  （来源：03 实现与 [03 design](../03-credits/design.md)）
- 版本冻结（07）：`agent_versions` 有封存触发器 `agent_versions_frozen`，版本行只允许从 ACTIVE 改为 SUPERSEDED；`price_mode` / `price_credits` 在审核通过时写入（来源：`packages/database/prisma/migrations/20261220120000_registry_hardening`、`apps/api/src/registry/registry.service.ts`）。
- 本机没有 Docker；PostgreSQL 用 Postgres.app，Redis 从源码编译（来源：`AGENTS.md`「本机环境」）。
- 测试命令：`pnpm typecheck && pnpm lint`、`pnpm test`（串行）、`pnpm test:e2e`、`pnpm test:provider`（来源：`AGENTS.md`「常用命令」）。

## 分阶段交付

报价快照表 `quotes` / `quote_items` 与 Job 终态由 [13 TASK-001](../13-job-dispatch/task.md) 建立，验收触发结算属于 [16](../16-acceptance-reviews/requirements.md)。本阶段提供结算、发奖、对账的仓储能力，以下两项原计划“待 13”，现状见每项说明：

- DES-004 中 Job / 报价项一致性对账：SETTLED 冻结的消费额等于已交付项与平台费之和；COMPLETED Job 的每个已交付项恰有一条奖励。
- `credit_holds.quote_id`、奖励流水的 `job_id` / `quote_item_id` / `invocation_id` 的外键，随 13 建表补上。
  - 13 进展（2026-12-20，迁移 `20261221080000_jobs_dispatch`）：`credit_holds.job_id`、`credit_holds.quote_id` 外键已补（`NOT VALID`：不回溯校验 13 之前的历史行，新写入一律校验）。
  - 奖励流水的 `job_id` / `quote_item_id` / `invocation_id` 外键与 Job / 报价项一致性对账改由 [16](../16-acceptance-reviews/requirements.md) 随验收结算一起补：13 不产生结算与奖励，16 才是这些字段的首个写入方。

## 与原设计的差异

1. **价格版本由触发器保证与版本一致**：
   - `agent_versions.price_version_id` 改为 UUID 外键，指向 `agent_pricing`。
   - BEFORE INSERT 触发器 `agent_versions_price_version`：未指定价格版本时，按版本报价自动创建；指定时校验 Agent、版本号、模式、金额都一致。
   - 07 审核通过时显式调用 `createPriceVersion`。
   - 非空用 `CHECK` 而不是 NOT NULL，这样 ORM 层可以不传（测试夹具直接写版本时由触发器补齐）。
   - 迁移为已有版本回填价格版本，回填期间临时停用封存触发器。
2. **固定报价上限 100000**：07 原来的上限是 1000000，改为 REQ-001 规定的 100000，作为 `AGENT_LIMITS.maxPriceCredits` 单处定义。07 草稿校验、`assertServicePrice`、数据库 CHECK 都以它为准。运营字典接入前是常量（CR）。
   07 时期冻结的历史高价版本保留原价：CHECK 在回填后以 `NOT VALID` 添加，只约束新写入的价格版本（CR2）。
3. **报价计算放在 contracts**：`computeQuote` / `platformFeeOf` / `rewardPointsOf` 是纯函数，13 生成快照、前端预览共用；数据库仓储 `pricing.quote` 负责读取冻结价格与当前费率。
4. **结算明细存在冻结记录上**：没有新建结算表。`credit_holds` 增加 `quote_id`、`settlement_key`（唯一）、`settlement_items`、`platform_fee`。CHECK 约束保证三者同时存在，且只出现在终态冻结上。`finalAmount` 复用 03 已有的 `consumed`。
5. **奖励发给版本所属开发者**：`grantRewards` 按 `agentVersionId` 查出开发者，不信任调用方传入的开发者 ID。
6. **冲正原因分离（CR）**：开发者只能看到原因码 `reasonCode`（争议改判 / 验收撤销 / 平台更正）；`reason` 只保存内部说明，接口不返回，避免争议细节中的用户身份或任务内容泄露给服务方。
7. **UUID 规范化（CR）**：业务键、去重前统一转为小写 UUID（`repositories/ids.ts`）。另加部分唯一索引“同一报价项只有一条 GRANT”兜底。重放和冲正按“报价项 + GRANT”定位原流水，不依赖业务键的字面形式（CR2）。
9. **奖励写入先锁账户（CR2）**：发放与冲正在写流水前，按开发者 ID 顺序确保账户存在并 `FOR UPDATE` 锁定。涉及同一开发者的并发事务因此在插入流水前就已串行，部分重叠的批次也不会出现“账户锁 ↔ 唯一索引”的循环等待。
10. **迁移合并（CR2）**：11 的表、约束与加固内容合并为一个迁移 `20261221060000_pricing_rewards`，表与约束同时建立，不存在修复前格式的奖励数据需要升级。
8. **奖励余额 BIGINT（CR）**：奖励只增不减，累计可能超过 32 位整数；单条流水仍是 INTEGER。

## 设计项

- [x] DES-001 价格版本与平台费规则（关联 REQ-001、REQ-002）
  - 实现方案：
    - `AgentPricing(id, agentId, version, mode FREE/FIXED, credits)`，`(agent_id, version)` 唯一；`forbid_mutation` 触发器禁止修改与删除；CHECK 约束（NOT VALID）：free 为 0，fixed 为 1–100000。
    - `PlatformFeeRule(version PK, rateBps 0–10000, minCredits ≥ 0, effectiveFrom)` 追加型，迁移写入默认版本 1（10%）。
    - 仓储 `packages/database/src/repositories/pricing.ts`：`createPriceVersion`、`priceModeOf`、`ensureDefaultFeeRule`、`createFeeRule`、`currentFeeRule`（取生效时间不晚于现在的最新版本）、`quote`。
    - 平台费 = max(最低收费, ceil(小计 × 费率))，小计为 0 时为 0，用整数运算。
  - 涉及文件：
    - 新增：`packages/contracts/src/service-pricing.ts`、`packages/database/src/repositories/pricing.ts`、迁移 `20261221060000_pricing_rewards`；
    - 修改：`packages/contracts/src/{registry,index}.ts`、`packages/database/prisma/schema.prisma`、`packages/database/src/{index,errors}.ts`、`apps/api/src/registry/registry.service.ts`（审核通过时创建价格版本）、`apps/api/src/common/errors/all-exceptions.filter.ts`。
  - 接口与数据变化：新增 `agent_pricing`、`platform_fee_rules` 表；`agent_versions.price_version_id` 改为 UUID 外键并要求非空。
  - 验证方式：`packages/contracts/test/service-pricing.spec.ts`（7）、`packages/database/test/pricing.int-spec.ts`（7）、`apps/api/test/registry-lifecycle.int-spec.ts`（审核通过后断言价格版本）。
  - 完成证据：全部通过，覆盖以下场景：
    - PRD 两个示例（330、770）、免费服务平台费为 0、取整边界与最低收费；
    - 价格版本自动创建且与版本一致，不一致被拒绝；价格版本与版本行都不能修改或删除；
    - 上限 100000 / 100001 的边界（contracts 与数据库约束），约束为 NOT VALID；
    - 升级路径（临时数据库）：07 时期报价 500000 的历史版本回填后保留原价并关联价格版本，新版本超过上限被拒绝；
    - 新版本改价不影响旧版本报价；
    - 费率版本按生效时间选取，未配置时报错。

    `pnpm test` 全部通过（2026-12-20）。
- [x] DES-002 冻结扩展与部分结算（关联 REQ-003）
  - 实现方案：
    - 03 的 `finalize` 拆为 `lockHold`（`FOR UPDATE`）与 `finalizeLocked`，`settle` / `release` 行为不变。
    - 新增 `settleItems(db, holdId, { items[{quoteItemId, amount}], platformFee, businessKey })`：消费 = 已交付项服务费之和 + 平台费，其余释放。规则如下：
      - 同一业务键重复调用返回首次结果（`applied: false`）；
      - 已被其他结算或释放处理的冻结返回 `HOLD_FINALIZED`；
      - 业务键已用于其他冻结返回 `IDEMPOTENCY_CONFLICT`；
      - 没有交付项时全部释放，不能单独收取平台费。
    - `hold()` 的 refs 增加 `quoteId`；幂等时比较规范化后的 jobId / runId / quoteId（CR）。
  - 涉及文件：`packages/database/src/repositories/{credits,ids}.ts`、迁移（`credit_holds` 增列与约束）。
  - 接口与数据变化：`credit_holds` 增加 `quote_id`、`settlement_key`、`settlement_items`、`platform_fee`。
  - 验证方式：`packages/database/test/credits-settle-items.int-spec.ts`（9）；03 原有测试全部通过。
  - 完成证据：9 项通过，覆盖以下场景：
    - 冻结 400、三项全部交付 → 消费 330、释放 70，流水与对账一致；
    - 部分交付按 2 项及其平台费结算；
    - 不同业务键、3 个独立连接并发结算只生效一次，余额与冻结非负（AT-24、AT-25）；
    - 重放与终态冲突；参数校验；数据库约束；
    - 冻结关联不同返回冲突；大小写不同的同一报价项不能重复计费。
- [x] DES-003 贡献奖励（关联 REQ-004）
  - 实现方案：
    - `DeveloperRewardAccount(developerId PK, balance BIGINT ≥ 0)`。
    - `DeveloperRewardLedger`：追加型；业务键 `reward:<quoteItemId>` 唯一；GRANT 为正、REVERSAL 为负且指向原流水；`reason_code` 只在冲正上出现。
    - `grantRewards`：奖励 = floor(服务费 × 比例)，默认 100%，为 0 的项不写流水；先按开发者 ID 顺序锁定账户，再按 (开发者, 报价项) 顺序写流水。
    - `reverseReward({ quoteItemId, reasonCode, note })` 只冲正一次。
    - 接口 `GET /api/v1/developer/rewards?from&to&page&pageSize`（DEVELOPER 角色，只查自己）返回余额、累计发放与流水：来源服务、版本、任务、报价项、服务费、原因码。
    - 页面 `/developer/rewards`，开发者中心入口改为可用。
  - 涉及文件：
    - 新增：`packages/database/src/repositories/rewards.ts`、`apps/api/src/rewards/*`、`apps/web/src/features/rewards/api.ts`、`apps/web/src/pages/developer/Rewards.tsx`；
    - 修改：`apps/api/src/app.module.ts`、`apps/web/src/{navigation,router}.tsx`、`apps/web/src/features/credits/api.ts`（导出 `qs`、`sameUserPlaceholder` 复用）。
  - 接口与数据变化：新增 2 张表、1 个接口。
  - 验证方式：`packages/database/test/rewards.int-spec.ts`（10）、`apps/api/test/rewards-api.int-spec.ts`（3）、`apps/web/e2e/developer-rewards.spec.ts`（1）。
  - 完成证据：全部通过，覆盖以下场景：
    - 按服务费发给对应开发者，免费服务不发；
    - 重复与并发发放只生效一次，含大小写不同的同一报价项；部分唯一索引兜底；
    - 同一开发者多项逆序、部分重叠批次并发不死锁（去掉账户预锁时该测试失败）；
    - 旧格式（大写）业务键的发放仍可重放与冲正；
    - 冲正只一次，余额正确，内部说明不出现在响应和页面中；
    - 累计余额超过 32 位整数；
    - 接口只返回自己的数据，字段白名单；普通用户 403、未登录 401、参数 400；
    - E2E：从开发者中心进入，显示余额、累计发放与流水；其他开发者看不到。

    `pnpm test:e2e` 37 项通过（2026-12-20）。
- [x] DES-004 对账扩展（关联 REQ-005）
  - 实现方案：
    - 已完成：`reconcileRewards` 检查奖励账户余额等于流水之和，有流水但没有账户也算差异。
    - 移交 [16 TASK-001](../16-acceptance-reviews/task.md)：SETTLED 冻结与报价项、Job 终态的一致性检查（`quotes` / `quote_items` 已由 13 建立，结算与发奖由 16 首次写入），差异进入 18 的告警列表。2026-12-22 已由 16 完成（`reconcileSettlements` + `recordReconcileAlerts`，零金额结算的 RELEASED 冻结同样核对；证据见 16 task.md TASK-001.01/.02）。
  - 涉及文件：`packages/database/src/repositories/rewards.ts`（已完成部分）。
  - 接口与数据变化：对账结果 `RewardReconcileDiff`。
  - 验证方式：`rewards.int-spec.ts` 中 REQ-005 用例。
  - 完成证据：人为改动余额、写入孤立流水后都能报告差异。Job 一致性部分移交 16，本项保持未勾选。

## 待确认项

1. 奖励比例 100%、平台费率 10%、固定报价上限 100000 为 PRD 示例或假设值，需运营评审；运营字典接入前为常量。
2. free 服务不收平台费（小计为 0 时平台费为 0）。
3. 03 中按 Token 计价的 `price_versions` / `usage_records` 保留给平台内部 AI 调用（P1 Planner/Reviewer），不用于外部服务报价。
4. 部分交付时的平台费由调用方（13/16）按报价快照的费率规则计算后传入 `settleItems`，可直接用 `platformFeeOf(已交付小计, 快照规则)`。
5. 07 时期报价超过 100000 的历史版本保留原价、可继续被报价；如需下架或改价，由开发者发布新版本（新版本受 100000 上限约束）。
