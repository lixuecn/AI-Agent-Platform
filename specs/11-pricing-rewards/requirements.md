# 11 服务报价、平台费与贡献奖励 — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) §1.3（虚拟积分、服务报价、贡献奖励）、§4.4（Credit Hold 部分结算）、FR-14（free/fixed 报价、平台费、成功验收才计费、技术重试不额外计费、贡献奖励独立账簿、对账）、§10（agent_pricing、quotes/quote_items、credit_holds、developer_reward_ledger）、§10.2、§11.1（/developer/rewards）、AT-24、AT-25。

## 目标

把 03 的积分体系从“按 Token/调用用量计价”扩展为 PRD FR-14 的“服务固定报价 + 平台附加费”：价格随 Agent 版本冻结，报价可快照，冻结支持按报价项部分结算；开发者按成功验收的服务价获得不可提现、不可转让的贡献奖励（独立账簿），并纳入对账。

## 用户

任务发布者（报价、冻结与结算）、Agent 开发者（奖励流水）、管理员（费率配置、对账）。

## 范围

- 价格版本：Agent 版本的 priceMode（free | fixed）与 priceCredits，版本化且不可修改。
- 平台费规则：费率版本（默认示例 10%，向上取整）。
- 报价计算服务（供 13 的报价快照使用）：服务费小计、平台费、总额。
- 03 冻结扩展：冻结关联 jobId/runId；按报价项部分结算（同一冻结只最终处理一次）。
- 贡献奖励账簿：发放规则、流水、账户余额、`/developer/rewards` 页面。
- 对账扩展：用户积分（03）+ 奖励账簿 + Job 终态一致性。

## 非目标

- 报价快照表、Job 创建事务（见 [13](../13-job-dispatch/requirements.md)）。
- 验收触发结算（见 [16](../16-acceptance-reviews/requirements.md)；本目录提供结算与发奖服务）。
- 按量计价（per token/per call）的外部服务报价（PRD P0 只支持 free/fixed；03 的模型/工具单价表保留给平台内部 AI 调用，如 P1 Planner）。
- 真实支付、提现、转账（PRD §1.3 明确排除）。

## 需求

### REQ-001 价格版本

- 业务规则：`createPriceVersion(agentId, {mode, credits})` 在 07 审核通过时调用；`(agent_id, version)` 唯一；记录不可 UPDATE/DELETE（触发器）；free 时 credits = 0；fixed 时 credits 为 1–100000 的整数（上限由运营字典配置）。
- 验收条件：直接修改价格版本被拒绝；新版本不影响已冻结报价引用的旧价格。

### REQ-002 平台费与报价计算

- 业务规则：平台费规则版本 `{rateBps, minCredits, rounding:"ceil"}`，默认 1000 bps（10%）；`quote(items[{agentVersionId, quantity=1}])` 返回每项服务费、服务费小计、平台费 = ceil(小计 × rate)（小计为 0 时平台费 0）、总额与使用的规则版本。例：服务费 100 + 120 + 80，费率 10% → 平台费 30、总额 330（PRD FR-14 示例）；700 + 70 = 770（PRD §4.3）。
- 验收条件：单元测试覆盖 PRD 两个示例与 free 服务、取整边界。

### REQ-003 冻结扩展与部分结算

- 业务规则：在 03 hold/settle/release 基础上：冻结记录增加 `jobId?`、`runId?`、`quoteId?`；新增 `settleItems(holdId, items[{quoteItemId, amount}], platformFee, businessKey)`：在一个事务内计算本次实际消费 = 已交付项服务费 + 对应平台费，扣减冻结、释放余量、写结算与释放流水、标记 hold SETTLED（final_amount）；同一 hold 只能最终处理一次（重复调用按 businessKey 幂等返回首次结果）；技术重试不产生额外费用（PRD FR-14）。增加预算须用户主动发起新的冻结。
- 验收条件：集成测试：冻结 400、三项全部交付 → 消费 330、释放 70；部分交付（2 项）→ 按已交付项及其平台费结算、其余释放；并发两次结算只生效一次；余额与冻结始终非负（AT-24、AT-25）。

### REQ-004 贡献奖励

- 业务规则：`developer_reward_accounts(developerId, balance)` 与追加型 `developer_reward_ledger(id, developerId, invocationId?, jobId, rewardPoints, businessKey UNIQUE, type GRANT/REVERSAL, createdAt)`；验收结算时对每个已交付的服务项按 `服务费 × 奖励比例`（默认 100%，取整向下）发放奖励，businessKey = `reward:<quoteItemId>`；争议改判时以冲正流水撤销（不删除）；奖励不可提现、不可转让、不可用于支付任务（与用户积分分账，PRD FR-14）。
- 接口与页面：`GET /api/v1/developer/rewards?from&to&page` 返回余额与流水（来源 Job/服务项、不含用户身份与任务内容）；`/developer/rewards` 页面。
- 验收条件：重复验收或重复结算事件只发放一次奖励；开发者只看到自己的奖励；冲正后余额正确。

### REQ-005 对账扩展

- 业务规则：在 03 对账基础上增加：奖励账户余额 = 流水之和；每个 SETTLED hold 的消费额 = 对应 Job 已交付报价项与平台费之和；COMPLETED Job 的每个已交付项恰有一条奖励发放（free 服务除外）。差异进入 18 的告警列表。
- 验收条件：人为制造奖励流水缺失后对账报告差异。

## 待确认项

1. 奖励比例（默认服务费的 100%）与平台费率（10%）为 PRD 示例或假设值，需运营评审。
2. free 服务是否收取平台费：假设小计为 0 时平台费为 0。
3. 03 中按 Token 计价的 `price_versions` 与 `usage_records` 保留用于平台内部 AI 调用（P1 Planner/Reviewer），不用于外部服务报价。
