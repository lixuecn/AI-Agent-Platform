# 03 积分账户与用量计量 — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) FR-14（积分账户、冻结、流水、对账）、§4.4（冻结状态机）、§10（积分相关表）、§11.1（/credits/*）。

## 目标

提供不可提现、不可转让的虚拟积分账户，支持冻结、结算、释放、调整和可对账的追加流水，以及基于价格版本的用量计量。用户侧按固定报价结算与开发者贡献奖励由 [11](../11-pricing-rewards/requirements.md) 在本目录之上扩展；用量计量用于平台内部模型与工具调用（[28](../28-hosted-agents/requirements.md)、[23](../23-planner-dynamic-matching/requirements.md)）。

## 用户

普通用户（查看账户、流水、用量）；系统（任务创建与执行时冻结、计量、结算）；管理员（调整与对账，界面见 18）。

## 范围

- 积分账户开户与注册赠送。
- 冻结（HELD）、结算（SETTLED）、释放（RELEASED）及其幂等与并发控制。
- 追加式流水、冲正、管理员调整（服务层）。
- 价格版本与用量记录、预算检查。
- 对账服务。
- 积分账户页面 `/account/credits`、个人中心可用积分展示。

## 非目标

- 真实支付、充值、提现、转账（PRD §1.3、FR-14 明确不做）。
- 报价、平台附加费、按报价项部分结算与开发者贡献奖励（见 [11](../11-pricing-rewards/requirements.md)）。
- 管理员调整与对账的界面和接口（见 [18-admin-console](../18-admin-console/requirements.md)）。
- 模型/工具价格版本的管理（P2，随 [28](../28-hosted-agents/requirements.md) 交付）。
- 何时触发冻结、结算由调用方决定：任务创建见 [13](../13-job-dispatch/requirements.md)，验收结算见 [16](../16-acceptance-reviews/requirements.md)。

## 需求

### REQ-001 账户开户与赠送

- 业务规则：用户注册成功时在同一事务中创建积分账户，并按配置赠送初始积分（默认 1000，`CREDITS_SIGNUP_GRANT` 可配置，0 表示不赠送）；积分为非负整数。
- 触发条件：[02 REQ-001](../02-auth-account/requirements.md) 注册成功。
- 预期结果：`credit_accounts.available = 赠送额`，流水新增一条 `GRANT_SIGNUP`，业务键 `signup:<userId>`。
- 异常边界：开户失败时注册整体回滚；同一用户重复调用开户不产生第二份赠送。
- 验收条件：集成测试注册后账户余额为配置值，流水 1 条；对同一用户重复开户，流水仍为 1 条。

### REQ-002 冻结

- REQ-002.01 冻结预算
  - 业务规则：`hold(userId, amount, {jobId, runId}, businessKey)`，`amount` 为正整数且 `available >= amount`；原子执行 `available -= amount, held += amount`；创建 `credit_holds`（HELD）与 `HOLD` 流水。
  - 触发条件：创建任务、重跑、调试 Run（调用方在自身事务内调用）。
  - 预期结果：返回 holdId。
  - 异常边界：余额不足抛 `INSUFFICIENT_CREDITS`（402），不写任何记录；同一业务键重复调用返回已存在的 hold，不重复扣减。
  - 验收条件：余额 100 时并发 20 个各冻结 10 的请求，恰好 10 个成功、余额不为负；同一业务键调用两次只冻结一次。

### REQ-003 结算与释放

- REQ-003.01 结算：`settle(holdId, consumed)`，`0 <= consumed <= hold.amount`；`held -= amount`，`available += amount - consumed`；hold 状态变为 SETTLED（consumed = 0 时为 RELEASED）；写 `SETTLE`（消耗部分）与 `RELEASE`（剩余部分，>0 时）流水。异常：hold 非 HELD 状态时返回已有结果，不重复变更（幂等）；`consumed > amount` 抛错并拒绝。验收：重复调用 settle 只生效一次；结算后 `available + held` 与流水汇总一致。
- REQ-003.02 释放：`release(holdId, {consumed, reason})` 用于失败、取消，规则：用户取消按已产生的实际消耗计费；平台侧故障（模型/工具/系统错误）默认消耗记 0（平台承担，见待确认 2）；其余与结算相同的记账规则。验收：失败 Run 释放后 hold 为 RELEASED，可用余额恢复。
- REQ-003.03 状态约束：同一 hold 最终只能结算或释放一次（PRD §4.4）。验收：先 release 后 settle，第二次调用不改变余额并返回当前终态。

### REQ-004 用量计量与预算控制

- REQ-004.01 价格版本：价格版本记录模型（每 1000 输入/输出 Token 的积分）、图片（每次）、工具（每次或固定）单价；同一时间只有一个生效版本；版本创建后不可修改，只能新建。验收：尝试修改已有版本被拒绝。
- REQ-004.02 用量记录：每次模型调用或计费工具调用写入 `usage_records`（provider、model、input/output tokens、units、price_version、credits），credits 按当前生效价格计算，单条向上取整为整数。验收：给定价格与 Token 数，单元测试断言积分计算结果。
- REQ-004.03 预算检查：`getConsumed(holdId)` 汇总该 hold 关联 Run 的用量积分；`canSpend(holdId, estimate)` 判断是否超出冻结额。运行时在每次模型/工具调用前检查，超出则停止后续执行（由 [28](../28-hosted-agents/requirements.md) 执行）。验收：消耗 190/200 时，预估 20 的调用被判定不可执行。
- REQ-004.04 防重复计量：同一调用的用量以 `idempotency_key` 唯一，重复写入被忽略。验收：同一 key 写入两次，只有一条记录。

### REQ-005 流水与调整

- REQ-005.01 追加式流水：流水只能插入，不能更新或删除；字段含 business_key（唯一）、delta_available、delta_held、type、关联 hold/job/run、操作人、原因。验收：数据库层禁止 UPDATE/DELETE（触发器），测试执行更新时报错。
- REQ-005.02 管理员调整（服务层）：`adjust(userId, delta, reason, actorId, businessKey)`，单次绝对值不超过 `CREDITS_ADMIN_ADJUST_MAX`（默认 100000），扣减不能使可用余额为负；必须填写原因；写审计日志。验收：扣减超过余额被拒绝；调整流水和审计记录同时存在。
- REQ-005.03 冲正：错误流水通过新增 `REVERSAL` 流水补偿（引用原流水），不修改原流水。验收：冲正后余额回到原值，原流水不变。

### REQ-006 对账

- 业务规则：对每个账户校验 `available = Σ delta_available`、`held = Σ delta_held`，以及 `held = Σ 状态为 HELD 的冻结金额`。
- 预期结果：返回不一致账户列表（userId、差异值）。
- 验收条件：正常流程后对账无差异；人为篡改账户余额后对账能检出。

### REQ-007 积分账户页面

- REQ-007.01 账户概览：`/account/credits` 显示可用、冻结、累计消费（Σ SETTLE 消耗）；个人中心与页头显示可用积分。
- REQ-007.02 流水历史：按类型、日期范围筛选，分页（每页 20），显示中文类型名、变动、关联任务链接、时间。
- REQ-007.03 用量统计：按模型、按任务汇总 Token 与积分（日期范围筛选）。
- 异常边界：无数据显示 Empty；加载失败显示 Error 并可重试。
- 验收条件：E2E 新用户看到赠送积分与 1 条流水；集成测试接口只返回当前用户数据。

## 待确认项

1. 注册赠送额度（默认 1000）与管理员单次调整上限（默认 100000）。
2. 用户侧费用规则（取消、失败、重做、平台故障）按 PRD FR-14 由 [11](../11-pricing-rewards/requirements.md) 与 [16](../16-acceptance-reviews/requirements.md) 确定；本目录只提供冻结、结算、释放原语。
3. 积分取整：单条用量向上取整，可能使小额调用至少计 1 积分。
4. 初始价格表数值未定，种子数据使用示例值。
