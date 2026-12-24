# 16 成果验收、结算与评价 — 设计

## 技术背景

> 来源：根 `AGENTS.md`（技术栈、命令、协作约定）、PRD §4.2 / §4.4 / FR-14 / FR-15 与现有代码。

- 结算与奖励：11 `settleItems`（锁冻结、结算已交付项、余量释放，`settlementKey` 幂等）、`grantRewards`（业务键 `reward:<quoteItemId>`）；03 冻结 `hold` / `release`（来源：11 设计、03 实现）。
- 状态与事件：13 的 Job/Run 状态机（contracts 转移表）、`runs.transition` 条件更新、`appendRunEvent`（严格 payload）、`enqueueOutbox`；锁顺序 API 任务 → 冻结，Worker Run → 任务 → 冻结（来源：13 设计）。
- 幂等：13 的 `Idempotency-Key` 认领与响应同事务（本目录把 13 的实现抽到 `apps/api/src/jobs/idempotency.ts` 共用）。
- 质量统计：10 `agentSuccessRates`（近 30 天成功率，门槛 `MIN_TRUSTED_SAMPLES = 5`）；12 市场排序与匹配质量分量。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：`AGENTS.md`）。

## 设计项

- [x] DES-001 验收通过与部分交付结算（关联 REQ-001、REQ-002）
  - 实现方案：
    - 交付项统一按 NodeRun → TaskAssignment → QuoteItem 计算（`acceptance.runItems`），NodeRun SUCCEEDED（产物已入库）即已交付；单服务与工作流相同。
    - 结算金额 `settlementOf`：全部交付用报价的平台费；部分交付按受理时冻结的费率版本对已交付服务费重算平台费（`platformFeeOf`）；服务费为 0 时平台费为 0。
    - `settleReview(tx, job)`：先锁任务行（`lockJob`），校验 REVIEWING 与 Run 已结束 → 11 `settleItems`（业务键 `accept:<runId>`）+ `grantRewards`（同事务）→ Job COMPLETED（`completed_at`）→ 关闭未结处理单 → 事件 `job.completed`、`credit.updated` → Outbox `settlement`（对账，去重键 `settlement:<jobId>`）。
    - `POST /jobs/:id/review` 带幂等键：认领、结算与响应同事务；并发的不同键请求在任务行锁上串行，后到者看到 COMPLETED 返回 409。
    - 部分交付：13/15 的 `failRun` / `cancelRun` 在模板 Run 有 SUCCEEDED 节点时改为 Job REVIEWING（`partial_delivery = true`），冻结保留，事件 `job.reviewing`；没有交付的仍按原规则失败/取消并全额释放。
  - 涉及文件：`packages/database/src/repositories/{acceptance.ts,runs.ts}`、`apps/api/src/reviews/{acceptance.service.ts,reviews.controller.ts}`、`apps/api/src/jobs/idempotency.ts`。
  - 接口与数据变化：`GET /jobs/:id/acceptance`、`POST /jobs/:id/review`（accept）；`jobs` 增加 `reviewing_at`、`review_reminded_at`、`partial_delivery`、`completed_at`；奖励流水补任务、报价项、调用外键（NOT VALID）。
  - 验证方式：`apps/api/test/acceptance.int-spec.ts`（AT-25 全额、并发、免费、部分交付、无交付）、`reconcile-v2.int-spec.ts`。
  - 完成证据：待 CR
- [x] DES-002 拒绝、重做与人工处理（关联 REQ-003）
  - 实现方案：
    - 处理单 `review_cases(job_id, run_id 唯一, kind REJECTED/OVERDUE, status OPEN/MANUAL/REDONE/ACCEPTED/SETTLED/REFUNDED, reason, expectation, over_limit, new_run_id, handled_by, handled_at, note, escalated_at)`；触发器禁止删除，原因、期望结果、任务与 Run 写入后不可改。
    - 拒绝：原因 10–1000 字符；已用重做次数（有 `new_run_id` 的处理单数）≥ `JOB_MAX_REDO`（默认 2）时直接 MANUAL（`over_limit`），否则 OPEN；冻结不变；事件 `job.rejected`。超期处理单（OVERDUE）上用户仍可拒绝，转为 REJECTED。
    - 重做（`POST /jobs/:id/redo`，幂等键，确认冻结金额 = 原报价合计，至少 1）：释放原冻结（REDO）→ 新冻结（`job-run:<runId>`）→ 新 Run（同报价、同工作流版本、runNo + 1、期限按原时长）→ 复制分配与数据外发同意 → 单服务节点 READY 并派发，模板节点 PENDING 并推进 → Job QUEUED → 处理单 REDONE；事件 `job.redo`（旧 Run）、`job.queued`（新 Run）。原服务版本不可执行时不创建 Run，处理单转人工。
    - 人工处理 `AcceptanceService.handle(caseId, action, handler, note)`（供 18）：`redo` / `settle`（按交付结算 = 同验收）/ `refund`（全额释放，Job FAILED，事件 `job.closed`）；同事务写审计 `review_case.<action>`；同一动作重复处理返回首次结果，不同动作 409。
    - 用户在 OPEN/MANUAL 处理单上验收通过：处理单 ACCEPTED。
  - 涉及文件：`packages/database/src/repositories/acceptance.ts`、`apps/api/src/reviews/acceptance.service.ts`、迁移 `20261226080000_acceptance_reviews`。
  - 接口与数据变化：`POST /jobs/:id/review`（reject）、`POST /jobs/:id/redo`；Job 状态机新增 REVIEWING → QUEUED；事件 `job.rejected`、`job.redo`、`job.closed`。
  - 验证方式：`apps/api/test/redo.int-spec.ts`（AT-26、上限、不可执行转人工、三种人工处理、超期）。
  - 完成证据：待 CR
- [x] DES-003 待验收提醒与超期（关联 REQ-004）
  - 实现方案：Worker `review-reminder` 队列每 10 分钟扫描：REVIEWING 超过 `REVIEW_REMIND_HOURS`（72）且未提醒的写站内通知（业务键 `review.remind:<runId>`）并记 `review_reminded_at`；超过 `REVIEW_ESCALATE_DAYS`（14）的建 OVERDUE 处理单或把 OPEN 处理单转 MANUAL，通知 `review.escalated:<runId>`；冻结不变、不扣款。每个任务单独事务、先锁任务行并复核。邮件未做（可选）。
  - 涉及文件：`apps/worker/src/queues/review-reminder.ts`、`apps/worker/src/config.ts`、`apps/api/src/reviews/reviews.controller.ts`（通知接口）、`apps/web/src/features/reviews/NotificationBell.tsx`。
  - 接口与数据变化：`notifications` 表；`GET /notifications`、`POST /notifications/:id/read`。
  - 验证方式：`apps/worker/test/review-reminder.int-spec.ts`。
  - 完成证据：待 CR
- [x] DES-004 评价与评分统计（关联 REQ-005、REQ-006）
  - 实现方案：
    - `reviews(job_id, agent_id, reviewer_id 唯一组合, rating 1–5, comment ≤ 1000, status VISIBLE/HIDDEN, counted)`；只能评价被验收 Run（任务当前 Run）中交付的服务，否则 403；任务 COMPLETED 后才能评价；重复提交为更新，提交 30 天后不能修改；同一评价人对同一服务 24 小时内已有计入评分的评价时新评价 `counted = false`（咨询锁串行化）。
    - 举报 `review_reports(review_id, reporter_id 唯一)`，P0 只记录。
    - 统计 `agent_rating_stats`：Worker `rating-rollup` 每 10 分钟对全部服务刷新近 90 天 counted 且可见评价的平均星级与样本数；同时写入 10 的成功率、质量分（contracts `qualityScore`：成功率与评分各按自己的门槛取值或中性 0.5 再平均）与近 30 天验收通过次数。样本 < 3 不展示数值（暂无可信评分）。
    - `GET /agents/:id/reviews`（公开，可发现性同详情，游标分页，不含任务内容，昵称脱敏）；详情带第一页与评分摘要。
  - 涉及文件：`apps/api/src/reviews/ratings.service.ts`、`apps/worker/src/queues/rating-rollup.ts`、`packages/contracts/src/{acceptance.ts,marketplace.ts}`。
  - 接口与数据变化：`GET/POST /jobs/:id/ratings`、`POST /reviews/:id/report`、`GET /agents/:id/reviews`；市场卡片 `rating` 增加 `windowDays`，详情 `reviews` 改为分页结构。
  - 验证方式：`apps/api/test/ratings.int-spec.ts`、`apps/worker/test/review-reminder.int-spec.ts`（评分统计用例）。
  - 完成证据：待 CR
- [x] DES-005 页面（关联 REQ-007）
  - 实现方案：任务详情验收面板（通过二次确认显示结算与释放金额、拒绝表单、重做确认冻结金额、已交付/未交付列表、处理单与人工处理状态、历史处理）；完成后评价组件；服务详情评价区（加载更多、举报）；页头站内通知；新事件文案。
  - 涉及文件：`apps/web/src/features/reviews/*`（新增）、`pages/jobs/JobDetail.tsx`、`pages/market/AgentDetail.tsx`、`layouts/AppLayout.tsx`、`features/jobs/labels.ts`。
  - 接口与数据变化：无。
  - 验证方式：`apps/web/e2e/acceptance.spec.ts`。
  - 完成证据：待 CR

## 跨目录影响

- 12：卡片与详情展示评分；`recommended` 排序按质量分、样本量、发布时间；`rating` 排序按可信评分（不可信排最后）、评分样本量、发布时间；热门服务按近 30 天验收通过次数，再按发布时间补齐；匹配质量分量的评分输入来自 `agent_rating_stats`（归一化 (avg − 1) / 4，门槛 3）。
- 10 G2-11：推荐排序已接入质量分。
- 11 TASK-004.02：对账与外键由 TASK-001.01 / 001.02 承接。
- 13/15：模板 Run 失败或取消时有交付节点进入部分交付待验收（15 R3-B01 用例的冻结断言随之改为 HELD / REVIEWING）。

## 决策与偏差

1. 人工“全额退还”关闭任务为 FAILED（不收费），与“失败不收费”一致；不新增状态。
2. 重做冻结 = max(原报价合计, 1)（03 冻结至少 1 积分）；免费服务的重做冻结 1、验收时结算 0 全部释放。
3. 重做时原 Run 冻结全额释放，按新 Run 结算（requirements 待确认项 1 的假设）。
4. 原服务版本不可执行时重做转人工，不创建注定失败的 Run。
5. 可评价的服务限定为被验收的当前 Run 中交付的服务（被拒绝重做的旧 Run 不算）。
6. 站内通知只做最小表与页头下拉；邮件提醒未实现（PRD 标注可选）。
7. 评分门槛 3 由本目录定义（`RATING_LIMITS.minSamples`），成功率门槛 5 仍由 10/12 定义；质量分公式放在 contracts `qualityScore`，市场推荐与匹配共用。

## CR 记录

### 第 1 轮（Codex，不通过：3 严重、7 一般、3 建议；全部核实属实，均已修复）

| 编号 | 问题 | 修复 | 回归证据 |
|---|---|---|---|
| B-01 | 新增 REVIEWING → QUEUED 后，失败任务的第二张重试报价可在待验收时受理，绕过验收且旧冻结遗留 | 13 受理重试报价时锁任务行后只允许 FAILED / CANCELLED，条件更新同样限定来源状态 | `acceptance-cr.int-spec.ts` B-01 |
| B-02 | 重试受理锁顺序 报价 → 积分账户 → 任务，与验收 任务 → 冻结 → 账户相反，可死锁 | 重试受理先锁并复核任务，再做配额（锁账户）与冻结 | `acceptance-cr.int-spec.ts` 并发用例 |
| B-03 | 验收、拒绝、重做请求未绑定用户确认的执行，旧确认框可结算下一次交付 | 契约增加 `runId`（验收另加 `settleCredits`），任务行锁内校验，不一致 409 | `acceptance-cr.int-spec.ts` B-03 |
| I-01 | 重做绕过受理配额 | 抽出 `jobs/quota.ts`（`assertJobQuota`）新建、重新执行与用户重做共用；人工批准重做不受配额限制（平台处理） | I-01 用例 |
| I-02 | 重做可执行性预检查在幂等认领之前，过期键可跳过检查、冲突键可能先转人工 | 全部检查移到认领与任务行锁之后；不可执行时转人工并把“已转人工”作为幂等响应记录，重放同样 409 | I-02 用例 |
| I-03 | 人工批准重做不检查原版本可执行性 | `acceptance.redoBlockedReason` 用户与人工重做共用，不可执行时处理单保持待处理、不动冻结 | I-03 用例 |
| I-04 | 迁移前已待验收的任务 `reviewing_at` 为空，永远不提醒、不转人工 | 新迁移 `20261226090000_backfill_reviewing_at` 按当前 Run 结束时间回填 | `review-reminder.int-spec.ts` I-04 |
| I-05 | 对账只比内部一致，平台费与消费额同时错误发现不了；明细重复被 Map 合并 | 按 `settlementOf` 独立计算应收服务费、平台费、总额，校验明细唯一与逐项金额 | I-05 用例 |
| I-06 | 推荐/评分分页跨统计刷新重复或漏项 | 游标带统计版本（最新刷新时间），版本变化旧游标 400；评分汇总整体一个事务提交；前端“从第一页重新加载” | I-06 用例 |
| I-07 | 人工处理、超期转人工后已打开的任务详情不刷新 | 待验收期间验收面板 15 秒轮询与聚焦刷新；执行或处理单变化时刷新任务详情、关闭确认框、作废旧操作键 | E2E 回归 |
| S-01 | 评价游标时间校验未复用市场规则，空游标当第一页 | 抽出 `common/cursor-keys.ts` 共用；评价查询空游标 400 | S-01 用例 |
| S-02 | 部分回归断言不独立 | 固定费率独立断言 3 / 33 / 467；旧 Run 交付服务评价 403；匹配门槛 2/3、4/5 边界；部分成功后取消 | `acceptance-cr.int-spec.ts`、`matching.spec.ts` |
| S-03 | 市场卡片评分缺统计窗口 | `ratingText` 显示窗口与样本数 | 页面 |

另：不可执行原因文案 `EXECUTABLE_REASON_LABELS` 从 13 的服务移到 contracts（13 报价与 16 重做共用，规则单处定义）。

### 第 2 轮（Codex，不通过：0 严重、3 一般、3 建议；第 1 轮 B-01、B-02、I-01…I-05、S-01、S-03 确认修复；全部核实属实，均已修复）

| 编号 | 问题 | 修复 | 回归证据 |
|---|---|---|---|
| R2-I01 | 先读统计版本、再单独查询分页，期间 Worker 刷新会让整页混用新旧统计 | 查询前后各读一次版本，一致才返回；续页不一致 400，首页最多重试 2 次，仍不稳定 503 | `acceptance-cr.int-spec.ts` R2-I01（在两次读版本之间模拟刷新） |
| R2-I02 | 重做确认框不受控，展示与提交的是最新数据，不是用户确认时看到的 | 验收、拒绝、重做确认框都改为打开时取快照，展示并提交快照；提交前快照与最新数据不一致则不提交，提示“交付已变化，请重新确认”并刷新；执行或处理单变化自动关闭 | `apps/web/test/acceptance-panel.spec.tsx`（3 例） |
| R2-I03 | 首次加载验收数据不与任务详情核对，两次请求间状态变化时页面不一致 | 任务详情传入 `currentRunId`；首次加载执行不一致或待验收却无可操作项时立即刷新 | `acceptance-panel.spec.tsx`（2 例） |
| R2-S01 | 幂等记录一律存 200 | 记录实际状态：验收/拒绝 200、重做受理 202、转人工 409 | R2-S01 用例 |
| R2-S02 | 验收与重试受理并发测试复用同一任务、验收前多一次查询 | 每轮新任务、参数预取后同时发出；断言验收 200、受理 409、冻结只结算一次（SETTLE 流水 1 条）、无新冻结 | B-02 并发用例 |
| R2-S03 | 零金额验收的冻结记为 RELEASED，不在对账范围 | 对账同时核对带结算业务键的 RELEASED 冻结 | `reconcile-v2.int-spec.ts` R2-S03 |

第 2 轮修复后验证（2026-12-21）：`pnpm typecheck` 17/17、`pnpm lint` 17/17；`pnpm test` 全部通过（contracts 71、database 129、workflow-engine 20、agent-runtime 13 + 8 跳过、tools 136、web 53、agent-gateway 96、service-governance 22、worker 115、api 326）；`pnpm test:e2e` 49 通过；`pnpm test:provider` 46/46。按约定 Codex 回归最多 2 轮，第 2 轮问题的复验需用户授权第 3 轮。

### 第 3 轮（用户授权；Codex，不通过：0 严重、2 一般、2 建议；R2-I01/I02、R2-S01/S02/S03、B-03、I-06、S-02 确认关闭；全部核实属实，均已修复，仅涉及前端）

| 编号 | 问题 | 修复 | 回归证据 |
|---|---|---|---|
| R3-I01 | 首次加载前已被人工结算/退还：验收数据同一执行、不可验收但带已关闭处理单，原判断漏掉，任务详情停在待验收 | 后端 `canAccept` 恰等于“任务待验收”，核对条件改为“执行相同且 `canAccept === reviewing`”；不一致即刷新两边 | `acceptance-panel.spec.tsx` R3-I01（SETTLED / REFUNDED / ACCEPTED） |
| R3-I02 | 验收数据已是新执行、任务详情仍是旧执行时仍可确认新交付 | 不一致期间隐藏全部操作、显示“正在同步交付信息…”、关闭确认框并作废操作键；提交前 `stillCurrent` 同时要求一致；不一致期间每 3 秒刷新两边直到一致 | R3-I02（2 例） |
| R3-S01 | 首次加载测试的三个条件混在一起 | 拆为：执行不同但都可验收；同一执行不可验收无处理单；同一执行已有终态处理单 | R3-S01（2 例）+ R3-I01 |
| R3-S02 | 执行变化后拒绝表单保留上一轮输入 | 执行或处理单变化、不一致时重置表单（拒绝弹窗 `forceRender`，表单始终挂载） | R3-S02 |

第 3 轮修复后验证（2026-12-21，后端未改动）：`pnpm typecheck` 17/17、`pnpm lint` 17/17；web vitest 60 通过（`acceptance-panel.spec.tsx` 12）；`pnpm test:e2e` 49 通过。

### 第 3 轮回归（Codex 记为第 4 轮，不通过：0 严重、2 一般、2 建议；R3-I01、R3-I02、R3-S01、R3-S02 确认修复；全部核实属实，均已修复，仅涉及前端）

| 编号 | 问题 | 修复 | 回归证据 |
|---|---|---|---|
| R4-I01 | 同步重试用 `invalidateQueries` 默认 `cancelRefetch: true`，任务详情请求慢于 3 秒时每次重试都取消它，详情永远写不进缓存 | 新增 `useSyncRefresh`：只刷新详情与验收，`cancelRefetch: false` | `acceptance-panel.spec.tsx` R4-I01（真实 `useJob`，详情请求 4.1 秒，最终同步且之后不再重试；改回旧刷新方式该用例失败） |
| R4-I02 | 同一 MANUAL 处理单从超期变为拒绝时 stamp 不变，旧拒绝框仍可提交 | stamp 加入处理单 id、类型与 `canReject`；快照加处理单类型；提交前分别校验对应的 `canAccept` / `canReject` / `canRedo` | R4-I02 |
| R4-S01 | 测试未验证详情查询真的被刷新 | R4-I01 用例挂载真实详情查询，断言收敛后停止重试 | R4-I01 |
| R4-S02 | 否定断言缺少前提 | 补输入成功断言、可重做的不一致场景、旧验收确认提交被拦截路径 | R4-S02（2 例）、R3-S02 |

修复后验证（2026-12-22，后端未改动）：`pnpm typecheck` 17/17、`pnpm lint` 17/17；web vitest 64 通过（`acceptance-panel.spec.tsx` 16）；`pnpm test:e2e` 49 通过。

### 第 5 轮（Codex：通过，0 严重、0 一般、1 建议）

R4-I01、R4-I02、R4-S02 确认关闭。R5-S01（慢请求测试中 `useJob` 挂载时自动重新请求，删掉同步刷新详情也能通过）已修复：该用例的 QueryClient 设 `refetchOnMount: false`，断言详情请求由同步刷新发起；删除 `useSyncRefresh` 中的详情刷新时该用例失败（已反向验证）。最终验证见 task.md “验收记录”。

## 待确认项

1. 站内通知为本目录新增的最小能力，若后续有统一通知中心需迁移。

## 后续修复验收

- [x] **取消后的部分交付**。取消后才收到的正文只作内部记录，不交付、不验收、不计费、不发奖励。取消前已成功的子节点保留原有部分验收和结算规则。
- 2026-12-23 API 集成测试 `delivery.int-spec.ts`、`jobs-api.int-spec.ts` 和两组 acceptance 用例共 56 项通过。Worker 的 `reconcile.int-spec.ts` 和 `workflow-run.int-spec.ts` 按 `取消|R2-S03` 筛选，15 项通过，44 项未运行，覆盖核对成功后释放冻结及部分交付结算。
