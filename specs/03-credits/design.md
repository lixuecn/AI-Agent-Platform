# 03 积分账户与用量计量 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 数据库：PostgreSQL + Prisma；流水用整数最小单位、追加记录、事务、唯一业务键、并发约束（来源：PRD FR-14、§10 约束）。
- 表：`credit_accounts`、`credit_holds`、`credit_ledger`、`usage_records`（来源：PRD §10）。
- 积分是业务事实来源，Redis 不作为积分唯一来源（来源：PRD §7.3）。
- 代码组织：仓储放 `packages/database`（来源：PRD §7.4 “Prisma schema, repositories”），api 与 worker 共用。
- 可复用模块：01 的 Prisma 包与错误类型；02 的 `AuditService`、`SessionGuard`、`UsersService.register`（[02 design](../02-auth-account/design.md)）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [x] DES-001 数据模型与数据库约束（关联 REQ-001、REQ-002、REQ-003、REQ-004、REQ-005）
  - 实现方案：
    - `CreditAccount`：userId（主键，FK users）、available Int、held Int、updatedAt；SQL `CHECK (available >= 0 AND held >= 0)`。
    - `CreditHold`：id、userId、amount、status（HELD/SETTLED/RELEASED）、jobId?、runId?、businessKey（唯一）、consumed?、releaseReason?、createdAt、finalizedAt?。jobId/runId 暂为普通字段，13 建表后补外键。
    - `CreditLedger`：id、userId、businessKey（唯一）、type（GRANT_SIGNUP、ADMIN_ADJUST、HOLD、SETTLE、RELEASE、REVERSAL）、deltaAvailable、deltaHeld、holdId?、jobId?、runId?、reversalOf?、actorId?、reason?、createdAt；迁移中加触发器 `BEFORE UPDATE OR DELETE ... RAISE EXCEPTION`。
    - `PriceVersion`：id、version（唯一递增）、items Json、effectiveFrom、createdAt；触发器禁止 UPDATE。
    - `UsageRecord`：id、holdId?、runId?、nodeRunId?、provider、model?、kind（LLM、IMAGE、TOOL）、inputTokens、outputTokens、units、priceVersion、credits、idempotencyKey（唯一）、createdAt。
  - 涉及文件：`packages/database/prisma/schema.prisma`（修改）、新迁移（含 CHECK 与触发器的手写 SQL）。
  - 接口与数据变化：新增 5 张表。
  - 验证方式：`credits-constraints.int-spec.ts`（负余额被 CHECK 拒绝、流水 UPDATE 被触发器拒绝）。
  - 完成证据：迁移 `20261219105422_credits`（5 表 + CHECK + `forbid_mutation` 触发器）、`20261219105500_credits_backfill`（存量用户补开账户）、`20261219111138_credits_usage_fk`（CR：usage/hold 外键）；`packages/database/test/credits-constraints.int-spec.ts` 4 项通过（负余额、流水 UPDATE/DELETE、价格版本修改、冻结金额/消耗范围均被拒绝）。偏差：`usage_records` 增加 `user_id`、`job_id` 列以支持按用户/按任务统计；`credit_holds.user_id` 加外键。
- [x] DES-002 积分仓储（关联 REQ-001、REQ-002、REQ-003、REQ-005）
  - 实现方案：`packages/database/src/repositories/credits.ts`，所有方法接受可选事务客户端 `tx`：
    - `openAccount(tx, userId, grant)`：`INSERT ... ON CONFLICT DO NOTHING`；grant > 0 时以业务键 `signup:<userId>` 写流水并加余额。
    - `hold`：先查 businessKey 是否存在（存在直接返回）；`UPDATE credit_accounts SET available = available - $1, held = held + $1 WHERE user_id = $2 AND available >= $1`，影响行数为 0 时抛 `InsufficientCreditsError`；插入 hold 与流水，唯一约束冲突（并发重复）时回滚并返回已有 hold。
    - `settle` / `release`：`SELECT ... FOR UPDATE` 锁定 hold；非 HELD 直接返回当前状态；按规则更新账户、写 SETTLE/RELEASE 流水（业务键 `settle:<holdId>`、`release:<holdId>`）。
    - `adjust`、`reverse`：校验上限与非负；写 ADMIN_ADJUST / REVERSAL 流水；调用方（api）负责审计。
  - 涉及文件：`packages/database/src/repositories/credits.ts`、`src/errors.ts`（新增）、`src/index.ts`（修改导出）。
  - 接口与数据变化：仓储 API（供 api、worker）。
  - 验证方式：`packages/database/test/credits.int-spec.ts`（并发冻结 20×10、幂等、settle/release 互斥、调整上限）。
  - 完成证据：`packages/database/src/repositories/{credits,db}.ts`、`src/errors.ts`；`test/credits.int-spec.ts` 25 项通过（并发 20×10 冻结恰好 10 成功、同键并发冻结一次、调用方事务回滚、settle/release 幂等与互斥、调整上限/余额/原因、并发同键调整与冲正只生效一次）。偏差：hold/adjust/reverse 采用“先 `ON CONFLICT DO NOTHING` 占业务键”实现幂等（唯一冲突会中止调用方事务）；adjust/reverse 返回 `{ledger, created}`；冲正仅限 GRANT_SIGNUP/ADMIN_ADJUST，冻结类错误用调整补偿。
- [x] DES-003 定价与用量（关联 REQ-004）
  - 实现方案：`packages/contracts/src/pricing.ts` 定义价格表 Zod schema：`{models: {[provider/model]: {inputPer1k, outputPer1k}}, images: {[provider/model]: perCall}, tools: {[toolId]: perCall}}`。`packages/database/src/repositories/usage.ts`：`getActivePriceVersion()`（最大 version 且 effectiveFrom <= now，进程内缓存 60 秒）；`calcCredits(price, usage)` 纯函数，`ceil` 取整；`recordUsage(tx, input)`：`INSERT ... ON CONFLICT (idempotency_key) DO NOTHING`；`getConsumed(holdId)` 汇总；`canSpend(holdId, estimate)`。未配置单价的模型或工具视为不可用（抛 `PRICE_NOT_CONFIGURED`），防止零成本调用。种子写入示例价格版本 v1。
  - 涉及文件：`packages/contracts/src/pricing.ts`、`packages/database/src/repositories/usage.ts`、`packages/database/prisma/seed.ts`（修改）（其余新增）。
  - 接口与数据变化：仓储 API。
  - 验证方式：`pricing.spec.ts`（计算与取整）、`usage.int-spec.ts`（幂等、canSpend）。
  - 完成证据：`packages/contracts/src/pricing.ts` + `test/pricing.spec.ts` 6 项通过（取整、浮点修正、按次计价、未配置单价）；`packages/database/src/repositories/usage.ts` + `test/usage.int-spec.ts` 10 项通过（幂等、并发幂等、参数不一致拒绝、他人冻结拒绝、版本生效时间、事务内价格不入缓存、canSpend 190/200）；种子写入示例价格 v1（`prisma/seed.ts`）。
- [x] DES-004 对账（关联 REQ-006）
  - 实现方案：`reconcile()` 单条 SQL：账户 LEFT JOIN 流水按 user 汇总，对比 available/held；再对比 HELD 冻结金额汇总；返回差异列表。
  - 涉及文件：`packages/database/src/repositories/credits.ts`（追加）。
  - 接口与数据变化：仓储 API（接口暴露见 18）。
  - 验证方式：`reconcile.int-spec.ts`（正常无差异；直接 UPDATE 账户后检出）。
  - 完成证据：`credits.reconcile()`（账户 ∪ 流水 ∪ 冻结 全量比对）；`test/reconcile.int-spec.ts` 3 项通过（正常无差异、篡改余额检出、冻结状态篡改检出）。
- [x] DES-005 积分 API 与注册接入（关联 REQ-001、REQ-007）
  - 实现方案：修改 02 的 `AuthService.register`，在同一 Prisma 事务中调用 `openAccount`。`CreditsController`：`GET /credits/account`（available、held、totalConsumed）、`GET /credits/ledger?type&from&to&page&pageSize`、`GET /credits/usage?groupBy=model|job&from&to`，均只查当前用户。`GET /users/me` 增加 `availableCredits` 字段。
  - 涉及文件：`apps/api/src/auth/auth.service.ts`（修改）、`apps/api/src/users/users.service.ts`（修改）、`apps/api/src/credits/{credits.module.ts,credits.controller.ts,credits.service.ts}`、`packages/contracts/src/credits.ts`（新增）。
  - 接口与数据变化：新增 3 个接口；`/users/me` 新增字段。
  - 验证方式：`credits.int-spec.ts`（注册赠送、仅返回本人数据、分页与筛选）。
  - 完成证据：`apps/api/src/credits/*`、`auth.service.ts`（注册+开户同事务）、`users.controller.ts`（`/users/me.availableCredits`）、`cli/create-admin.ts`（管理员开户）、`all-exceptions.filter.ts`（CreditsError 映射）、`config/env.ts`（`CREDITS_SIGNUP_GRANT`、`CREDITS_ADMIN_ADJUST_MAX`）；`apps/api/test/credits.int-spec.ts` 11 项、`credits-errors.spec.ts` 5 项通过（赠送额/0 赠送、开户失败注册回滚、只返回本人数据、分页筛选、非法参数 400、调整与审计同事务、重试不重复审计、上限可配）。
- [x] DES-006 积分账户页面（关联 REQ-007）
  - 实现方案：`/account/credits`：antd `Statistic` 三卡片；流水 `Table`（类型 `Select`、日期 `RangePicker`、服务端分页）；用量 `Tabs`（按模型/按任务）；页头 `CreditsBadge`。类型中文映射放 `features/credits/labels.ts`。
  - 涉及文件：`apps/web/src/features/credits/*`、`src/pages/Credits.tsx`、`src/layouts/AppLayout.tsx`（修改）（其余新增）。
  - 接口与数据变化：无。
  - 验证方式：Playwright `e2e/credits.spec.ts`。
  - 完成证据：`apps/web/src/pages/Credits.tsx`、`features/credits/{api.ts,labels.ts,CreditsBadge.tsx}`、`layouts/AppLayout.tsx`、`pages/Profile.tsx`；`e2e/credits.spec.ts` 3 项通过（新用户赠送 1000 与 1 条流水、页头/个人中心积分、筛选空状态、29 条流水分页、冻结/消费统计、按模型用量、未登录跳转）；`test/credits.spec.ts`（401 清空积分缓存）通过；桌面截图人工核对。

## 待确认项

1. 用 PostgreSQL 触发器保证流水不可修改（Prisma 不支持声明式表达，需要手写迁移 SQL）。
2. 费用规则与赠送额度：同 requirements.md 待确认项。
