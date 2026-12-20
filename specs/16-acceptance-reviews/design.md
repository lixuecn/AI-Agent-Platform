# 16 成果验收、结算与评价 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 结算与奖励：11 `settleItems`、`grantRewards`、`reverseReward`；03 冻结与流水事务、幂等预占业务键（来源：11 设计、03 实现）。
- 状态与事件：13 的 Job/Run 状态机、`appendRunEvent`；Outbox 与 `settlement` 队列（来源：13 设计）。
- 邮件：02 的 `MailService`（来源：现有代码 `apps/api/src/mail`）。
- 表：`reviews(job_id, agent_id, reviewer_id, rating, comment, status)`（来源：PRD §10）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 验收通过与部分交付结算（关联 REQ-001、REQ-002）
  - 实现方案：`ReviewsService.accept(jobId, user, idemKey)`：锁 Job → 校验状态 → 汇总已交付报价项（NodeRun SUCCEEDED 对应的 QuoteItem）→ 11 `settleItems` + `grantRewards`（同事务）→ Job COMPLETED → 事件；`deliveredItems(runId)` 统一计算单节点与工作流的交付项；Run FAILED/CANCELLED 且有交付项时 13/15 终态处理把 Job 置 REVIEWING（`partial=true`）。
  - 涉及文件：`apps/api/src/reviews/{acceptance.service.ts,delivered-items.ts}`（新增）、13/15 终态处理（修改）。
  - 接口与数据变化：`POST /jobs/:id/review`（accept）。
  - 验证方式：`acceptance.int-spec.ts`（全额、部分、并发）。
  - 完成证据：待开发
- [ ] DES-002 拒绝、重做与人工处理（关联 REQ-003）
  - 实现方案：`RedoRequest(id, jobId, runId, reason, expectation?, overLimit, status PENDING/APPROVED/SETTLED/REFUNDED, handledBy?, note?)`；`reject`、`redo`（释放原冻结、复制执行定义创建新 Run 与冻结、Outbox）、`handle(requestId, action, note, handler)`（审计、幂等）。
  - 涉及文件：`apps/api/src/reviews/redo.service.ts`（新增）、schema 与迁移。
  - 接口与数据变化：`POST /jobs/:id/review`（reject）、`POST /jobs/:id/redo`；人工处理服务方法。
  - 验证方式：`redo.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 待验收提醒与超期（关联 REQ-004）
  - 实现方案：Worker 定时任务扫描 REVIEWING；提醒写站内通知（`notifications` 表，简单实现）并可选邮件；超期生成人工处理项。
  - 涉及文件：`apps/worker/src/jobs/review-reminder.ts`（新增）、schema（通知表）。
  - 接口与数据变化：新增 `notifications` 表与 `GET /notifications`（最小实现）。
  - 验证方式：`review-reminder.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 评价与评分统计（关联 REQ-005、REQ-006）
  - 实现方案：`Review(id, jobId, agentId, reviewerId, rating, comment, status VISIBLE/HIDDEN, createdAt, updatedAt)` 唯一 `(jobId, agentId, reviewerId)`；`ReviewReport`；资格校验（该 Agent 有该 Job 的已交付 NodeRun）；统计物化表 `agent_rating_stats(agentId, avg, count, windowDays, refreshedAt)` 每 10 分钟刷新；`GET /agents/:id/reviews` 公开分页。
  - 涉及文件：`apps/api/src/reviews/ratings.*`、`apps/worker/src/jobs/rating-rollup.ts`（新增）、schema。
  - 接口与数据变化：`POST /jobs/:id/ratings`、`GET /agents/:id/reviews`。
  - 验证方式：`ratings.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-005 页面（关联 REQ-007）
  - 实现方案：任务详情验收面板、部分交付列表、评价组件、重做状态。
  - 涉及文件：`apps/web/src/features/acceptance/*`（新增）、`JobDetail.tsx`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/acceptance.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 站内通知为本目录新增的最小能力，若后续有统一通知中心需迁移。
