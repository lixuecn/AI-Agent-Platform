# 10 成果验收、评价与信用统计 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 状态：Job REVIEWING → COMPLETED；积分冻结 HELD → SETTLED/RELEASED 只发生一次（来源：PRD §4.4）。
- 表 `reviews(id, job_id, reviewer_id, rating, content)`（来源：PRD §8）。
- 成功率口径：成功终态 / 已终止，建议排除用户取消；无分母显示暂无数据（来源：PRD FR-13）。
- 信用统计需明确统计窗口与有效样本（来源：PRD FR-11）。
- 可复用模块：03 `settle`/`release`；07 `transitionJob`/`transitionRun`、`JobsService.retry` 的新 Run 创建逻辑、幂等拦截器、`usage.getConsumed`；02 `AuditService`；08 任务详情页组件。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 数据模型（关联 REQ-002、REQ-003、REQ-004）
  - 实现方案：
    - `Review`：id、jobId、reviewerId、agentId（冗余，便于统计）、rating Int（1–5 CHECK）、content、createdAt、updatedAt；唯一 (jobId, reviewerId)。
    - `RedoRequest`：id、jobId、runId、requesterId、reason、expectation?、status（PENDING/APPROVED/REJECTED/REFUNDED）、overLimit Boolean、resolvedBy?、resolution?、resolvedAt?、createdAt；部分唯一索引 `(job_id) WHERE status='PENDING'`。
    - `Job` 增加 `redoCount Int default 0`、`acceptedAt?`。
    - `AgentStats`：agentId（主键）、windowDays、terminalRuns、succeededRuns、avgDurationMs?、reviewCount、avgRating?、computedAt。
  - 涉及文件：`packages/database/prisma/schema.prisma`（修改）、迁移（含部分唯一索引与 CHECK）。
  - 接口与数据变化：新增 3 张表，`jobs` 增加 2 列。
  - 验证方式：`reviews-constraints.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 验收服务（关联 REQ-001、REQ-002.01、REQ-002.02）
  - 实现方案：`AcceptanceService.review(jobId, user, dto)`（经幂等拦截器）：事务内 `SELECT job FOR UPDATE` → 校验 REVIEWING 与当前 Run SUCCEEDED → accept：`consumed = getConsumed(holdId)` → `settle` → `transitionJob REVIEWING→COMPLETED` + `acceptedAt`；reject：插入 RedoRequest（`overLimit = job.redoCount >= JOB_MAX_REDO`），部分唯一索引冲突 → 409。
  - 涉及文件：`apps/api/src/acceptance/{acceptance.module.ts,acceptance.controller.ts,acceptance.service.ts}`、`packages/contracts/src/acceptance.ts`（新增）。
  - 接口与数据变化：`POST /api/v1/jobs/:id/review`；`GET /jobs/:id` 响应增加 `redoRequests[]`、`review?`。
  - 验证方式：`acceptance.int-spec.ts`（结算、并发验收、非 REVIEWING、原因长度、重复申请、超限标记）。
  - 完成证据：待开发
- [ ] DES-003 重做处理服务（关联 REQ-002.03）
  - 实现方案：`RedoResolutionService.resolve(requestId, adminId, action, note)`：事务内锁定申请（非 PENDING 直接返回当前结果）→ approve：拒绝 overLimit → `settle(原 hold, consumed)` → 复用 07 的 `createRunForJob(tx, job, {budget: job.budgetCredits})`（新 hold + Outbox，余额不足抛 402 并回滚）→ Job → QUEUED、`redoCount+1`；reject：`settle` → COMPLETED；refund：`release(consumed=0)` → COMPLETED；写 `AuditService.record('job.redo_<action>')`。
  - 涉及文件：`apps/api/src/acceptance/redo-resolution.service.ts`（新增）、`apps/api/src/jobs/jobs.service.ts`（修改：抽出 `createRunForJob`）。
  - 接口与数据变化：服务方法（接口见 13）。
  - 验证方式：`redo-resolution.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 评分（关联 REQ-003）
  - 实现方案：`PUT /api/v1/jobs/:id/rating {rating, content}`：校验 COMPLETED、mode ∈ {AGENT, AUTO}、owner；`upsert`，更新时校验 `createdAt + 30d > now`；`agentId` 取当前 Run 的 Agent。`GET /api/v1/agents/:id/reviews?page` 返回公开评价（昵称、星级、内容、时间，不含任务信息）供 11 使用。
  - 涉及文件：`apps/api/src/acceptance/rating.controller.ts`、`rating.service.ts`（新增）。
  - 接口与数据变化：`PUT /jobs/:id/rating`、`GET /agents/:id/reviews`。
  - 验证方式：`rating.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-005 信用统计（关联 REQ-004）
  - 实现方案：Worker repeatable job 每 10 分钟执行 `refreshAgentStats()`：一条聚合 SQL 合并两类来源——单 Agent Run（`runs.agent_version_id` → agent）与工作流节点运行（`node_runs.agent_version_id` → agent），条件 `kind='JOB' AND finished_at >= now() - window AND status IN ('SUCCEEDED','FAILED','CANCELLED') AND NOT (status='CANCELLED' AND cancel_source='USER')`；为此 07 的 Run/NodeRun 需记录取消来源 `cancelSource`（USER/SYSTEM），在本目录迁移中补充列并修改 07 取消逻辑写入该字段。评分聚合 reviews。`upsert` 到 `agent_stats`。读取函数 `getAgentCredibility(agentId)` 应用样本门槛返回 `{successRate|null, avgDurationMs|null, rating|null, reviewCount, terminalRuns, windowDays, reasonWhenNull}`。
  - 涉及文件：`apps/worker/src/maintenance/refresh-agent-stats.ts`、`packages/database/src/repositories/agent-stats.ts`（新增）；`packages/database/prisma/schema.prisma`、`apps/api/src/runs/runs.service.ts`（修改，写 cancelSource）。
  - 接口与数据变化：`runs`、`node_runs` 增加 `cancel_source` 列。
  - 验证方式：`agent-stats.int-spec.ts`（4/5 成功率、样本不足、工作流节点计入）。
  - 完成证据：待开发
- [ ] DES-006 验收与评价面板（关联 REQ-002.04、REQ-005）
  - 实现方案：`AcceptancePanel`（REVIEWING：显示实际消耗 `GET /jobs/:id` 中的 consumedCredits；通过按钮 Popconfirm；不通过 Modal + TextArea 计数校验）；`RedoRequestList`；`RatingForm`（antd Rate + TextArea）。提交按钮 loading 防重复；幂等键在组件挂载时生成。
  - 涉及文件：`apps/web/src/features/acceptance/*`（新增）、`src/pages/JobDetail.tsx`（修改）。
  - 接口与数据变化：无。
  - 验证方式：Playwright `e2e/acceptance.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 统计采用定时刷新（10 分钟）而非实时计算，市场展示有分钟级延迟。
2. 需要给 07 的 Run/NodeRun 增加取消来源字段以排除用户取消（本目录负责迁移与写入改动）。
3. 费用与上限：同 requirements.md。
