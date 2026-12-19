# 07 任务中心与异步执行 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 队列：Redis + BullMQ，API 为 Producer，独立 Worker 消费；初期 `agent-jobs`、`workflow-jobs`；最多 3 次执行；指数退避（来源：PRD FR-07）。
- 派发一致性：同一事务创建 Job、Run、积分冻结、Outbox；派发器投递 BullMQ；Run ID 与数据库约束去重；Worker 取得租约后执行（来源：PRD §7.3）。
- 表：`jobs`、`runs`、`node_runs`、`tool_calls`、`run_events`、`artifacts`、`outbox_events`；`run_events(run_id, seq)` 唯一（来源：PRD §8）。
- 接口：`/jobs`、`/jobs/:id`、`/jobs/:id/retry`、`/runs/:id`、`/runs/:id/cancel`、`/agents/:id/test`；202 异步受理（来源：PRD §9、§9.1）。
- 可复用模块：03 `credits.ts`（hold/settle/release）、`usage.ts`；04 `ToolGateway`、`ToolCallRecorder` 接口、预置工具；05 `createAgentRun`、`classifyError`、事件类型；06 `resolveRunnableVersion`、`AgentsService`；02 `SessionGuard`、`assertOwned`；01 存储驱动、Worker 骨架、`RateLimiter`。
- 测试命令：`pnpm test`（API/Worker 集成测试连真实 PostgreSQL/Redis）、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 数据模型（关联 REQ-001、REQ-002、REQ-008、REQ-009）
  - 实现方案：
    - `Job`：id、ownerId、title、description、categoryId?、mode（AGENT/AUTO/WORKFLOW）、agentId?、workflowId?、budgetCredits、outputRequirements Json、status、currentRunId?、createdAt、updatedAt；索引 (ownerId, status, createdAt)。
    - `Run`：id、jobId?、kind（JOB/DEBUG）、ownerId、attemptGroup Int、agentVersionId?、workflowVersionId?、configSnapshot Json?（仅 DEBUG）、status、attempts Int、maxAttempts Int（3）、holdId、leaseOwner?、leaseExpiresAt?、lastEventSeq Int、inputRef Json、outputRef Json?、errorCode?、errorMessage?、startedAt?、finishedAt?；SQL CHECK：`agent_version_id`、`workflow_version_id`、`config_snapshot` 恰有一个非空（PRD §8“Run 固定一种执行定义”）。
    - `NodeRun`：id、runId、nodeId、agentVersionId?、attempt、status、outputRef Json?、startedAt?、finishedAt?（单 Agent Run 使用固定 nodeId `agent`）。
    - `ToolCall`：id、runId、nodeRunId?、toolId、toolVersion、idempotencyKey（唯一）、status、argsSummary、resultSummary、result Json?（用于幂等回放，≤ 32 KB）、durationMs、usageCredits、createdAt。
    - `RunEvent`：runId、seq、type、nodeId?、payload Json、createdAt；主键 (runId, seq)。
    - `Artifact`：id、runId?、ownerId、kind（INPUT/OUTPUT）、storageKey、mimeType、filename、size、sha256、simulated、jobId?（INPUT 关联后填写）、createdAt。
    - `OutboxEvent`：id、aggregateId、type、payload Json、status（PENDING/DISPATCHED/FAILED）、retryCount、nextAttemptAt、createdAt、dispatchedAt?；索引 (status, nextAttemptAt)。
    - `IdempotencyRecord`：userId、key、requestHash、responseStatus、responseBody Json、createdAt；主键 (userId, key)。
    - 补外键：`credit_holds.job_id/run_id`。
  - 涉及文件：`packages/database/prisma/schema.prisma`（修改）、迁移（含 CHECK）。
  - 接口与数据变化：新增 8 张表。
  - 验证方式：`jobs-constraints.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 状态机（关联 REQ-002）
  - 实现方案：`packages/contracts/src/status.ts` 定义状态枚举、中文标签与转移表；`packages/database/src/repositories/runs.ts` 提供 `transitionRun(tx, runId, from[], to, patch)`（`updateMany where status in from`，count=0 返回 false）与 `transitionJob`。所有状态变更只走这两个函数，并在同事务写状态事件（DES-006）。
  - 涉及文件：`packages/contracts/src/status.ts`、`packages/database/src/repositories/runs.ts`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`status.spec.ts`（转移表）、`transition.int-spec.ts`（并发终态写入）。
  - 完成证据：待开发
- [ ] DES-003 创建任务、幂等、配额、附件（关联 REQ-001、REQ-010）
  - 实现方案：`IdempotencyInterceptor`：读取 `Idempotency-Key`，`requestHash = sha256(method+path+canonicalJSON(body))`；先 `INSERT ... ON CONFLICT DO NOTHING` 占位（responseStatus=0），占位失败则读取：hash 不同 → 409；处理中（status=0）→ 轮询等待最多 5 秒后返回已存结果或 409 `IDEMPOTENCY_IN_PROGRESS`；处理完成写回响应；业务失败时删除占位，允许重试。`JobsService.create`：校验 → 配额（计数查询）→ `resolveRunnableVersion` → 事务：创建 Job、Run、`hold`（业务键 `job:<jobId>:run:<runId>`）、关联附件、Outbox（type `run.dispatch`）、状态事件 `run.queued` → 202。`estimate`。`retry`：同事务新 Run + 新 hold + Outbox。附件 `AttachmentsController`（multer 10 MB + file-type）。清理任务：Worker 每小时删除 24 小时未关联的 INPUT 产物及其对象。
  - 涉及文件：`apps/api/src/common/idempotency.interceptor.ts`、`apps/api/src/jobs/{jobs.module.ts,jobs.controller.ts,jobs.service.ts,quota.service.ts}`、`apps/api/src/attachments/{attachments.module.ts,attachments.controller.ts}`、`packages/contracts/src/jobs.ts`、`apps/worker/src/maintenance/cleanup-attachments.ts`（新增）。
  - 接口与数据变化：`POST /jobs`、`POST /jobs/estimate`、`POST /jobs/:id/retry`、`POST /attachments`。
  - 验证方式：`jobs-create.int-spec.ts`（事务、余额不足、不可运行、并发同键 10 次、键冲突、配额、附件归属）、`jobs-retry.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 Outbox 派发器（关联 REQ-003、REQ-006）
  - 实现方案：Worker 进程内 `OutboxDispatcher`，每 1 秒：事务内 `SELECT ... WHERE status='PENDING' AND next_attempt_at <= now() ORDER BY created_at LIMIT 50 FOR UPDATE SKIP LOCKED` → `queue.add(name, payload, {jobId: runId + ':' + attempt, attempts: 1, removeOnComplete: 1000})` → 标记 DISPATCHED；异常时 `retryCount+1`、`nextAttemptAt = now + min(2^n, 60) s`，≥ 10 次标记 FAILED 并 `log.error({alert:true})`。BullMQ 的重试不使用自身 attempts（由业务 RETRY_WAIT + Outbox 控制），便于在数据库中保留尝试记录；jobId 含 attempt 保证同一尝试只入队一次。
  - 涉及文件：`apps/worker/src/outbox/dispatcher.ts`、`packages/database/src/repositories/outbox.ts`（新增）。
  - 接口与数据变化：队列 `agent-jobs`。
  - 验证方式：`outbox.int-spec.ts`（Redis 断开恢复、双派发器去重）。
  - 完成证据：待开发
- [ ] DES-005 Worker 执行、租约、重试、限流（关联 REQ-004）
  - 实现方案：`AgentJobProcessor.process(job)`：
    1. `acquireLease(runId, workerId)`：`UPDATE runs SET lease_owner, lease_expires_at = now()+30s, attempts = attempts+1, status='RUNNING' WHERE id=$1 AND (status IN ('QUEUED','RETRY_WAIT') OR (status='RUNNING' AND lease_expires_at < now()))`；失败则返回（丢弃）。
    2. 用户并发检查（RUNNING 计数 > 上限 → 回退租约、`job.moveToDelayed(now+5s)`）；供应商限流（Redis 每分钟计数）同理。
    3. 启动 `LeaseHeartbeat`（10 秒续约；续约失败立即 abort 本地执行，防止双执行）。
    4. 订阅 Redis 频道 `run:<id>:control` 收到 `cancel` 时 abort；同时心跳时读取状态是否为 CANCEL_REQUESTED。
    5. 构建上下文：`budget`（`canSpend` 基于 holdId；`recordUsage` 写 usage_records）、`toolGateway`（recorder/幂等存储基于 `tool_calls`）、`emit`（DES-006）、存储驱动；调用 `createAgentRun`。
    6. 结果处理：成功 → 产物入库 → `transitionRun RUNNING→SUCCEEDED` + Job → REVIEWING（DEBUG：直接 `settle(consumed)`）；`RuntimeError.retryable && attempts < maxAttempts` → RETRY_WAIT + Outbox（`nextAttemptAt = now + [5s, 20s][attempts-1]`）；否则 FAILED → Job FAILED → `release(holdId, {consumed: 平台侧故障 ? 0 : consumed})`；取消 → CANCELLED → `release(holdId, {consumed})`。
  - 涉及文件：`apps/worker/src/agent-jobs/{processor.ts,lease.ts,context.ts,result-handler.ts,rate-limit.ts}`、`apps/worker/src/persistence/{tool-call-store.ts,usage-budget.ts}`（新增）。
  - 接口与数据变化：Redis 频道 `run:<id>:control`。
  - 验证方式：`worker-execution.int-spec.ts`（成功闭环、重复投递只执行一次、429×3 → FAILED、401 → FAILED 一次、并发上限、释放冻结）。
  - 完成证据：待开发
- [ ] DES-006 事件写入与通知（关联 REQ-008）
  - 实现方案：`appendRunEvent(tx, runId, event)`：`UPDATE runs SET last_event_seq = last_event_seq + 1 WHERE id=$1 RETURNING last_event_seq` 取得序号（行锁保证递增无空洞），插入 `run_events`；调用方提交后执行 `redis.publish('run:<id>:events', seq)`（只发序号，SSE 端从数据库读取，保证“先持久化再推送”）。Worker 中运行时的 `emit` 使用独立短事务写入。
  - 涉及文件：`packages/database/src/repositories/run-events.ts`、`apps/worker/src/persistence/event-emitter.ts`（新增）。
  - 接口与数据变化：Redis 频道 `run:<id>:events`。
  - 验证方式：`run-events.int-spec.ts`（并发 100 事件序号连续）。
  - 完成证据：待开发
- [ ] DES-007 取消与恢复（关联 REQ-005、REQ-006）
  - 实现方案：`RunsService.cancel`：事务内 QUEUED/RETRY_WAIT → CANCELLED + release(consumed=0)（Outbox 中未派发的事件标记 DISPATCHED 跳过，Worker 领取时租约条件不满足自然丢弃）；RUNNING → CANCEL_REQUESTED，提交后 publish `cancel`。Worker `LeaseRecoverer` 每 15 秒扫描 `lease_expires_at < now() - 5s` 的 RUNNING/CANCEL_REQUESTED（`FOR UPDATE SKIP LOCKED`），按 REQ-006 规则处理并写事件。幂等保证：LLM 用量键由 Worker 传入前缀 `runId:<attempt>`，运行时拼接为 `runId:<attempt>:<nodeId>:llm:<step>`（每次尝试真实调用模型，用量都应计入）；工具副作用键使用 `runId:nodeId:<toolId>:<argsHash>`（跨尝试稳定，避免重复副作用）；产物以工具调用记录关联，重放时复用已记录产物。
  - 涉及文件：`apps/api/src/runs/{runs.module.ts,runs.controller.ts,runs.service.ts}`、`apps/worker/src/recovery/lease-recoverer.ts`（新增）。
  - 接口与数据变化：`POST /runs/:id/cancel`、`GET /runs/:id`。
  - 验证方式：`cancel.int-spec.ts`（排队中取消、执行中取消、终态 409）、`recovery.int-spec.ts`（kill Worker 子进程后恢复，积分与产物不重复）。
  - 完成证据：待开发
- [ ] DES-008 调试 Run（关联 REQ-007）
  - 实现方案：`AgentsController.test` → `DebugRunService`：校验 owner 与草稿完整性 → 事务：Run(kind=DEBUG, configSnapshot=草稿运行配置)、hold、Outbox。Worker 对 DEBUG 跳过可运行判定中“已发布”条件，仍校验模型与工具可用。`GET /agents/:id/test-runs` 列出最近 20 次调试 Run。
  - 涉及文件：`apps/api/src/agents/debug-run.service.ts`（新增）、`apps/api/src/agents/agents.controller.ts`（修改）。
  - 接口与数据变化：`POST /agents/:id/test`、`GET /agents/:id/test-runs`。
  - 验证方式：`debug-run.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-009 查询接口与页面（关联 REQ-011）
  - 实现方案：`GET /jobs`、`GET /jobs/:id`、`GET /runs/:id`（`assertOwned`）；序列化白名单（contracts `jobDetailSchema`、`runDetailSchema`）。前端：`/jobs` 表格 + 筛选；`/jobs/new` 分步表单（填写需求 → 选择 Agent（下拉搜索公开及本人可运行 Agent）→ 预算估算与附件 → 确认），提交时生成 `crypto.randomUUID()` 幂等键并在重试时复用；`/jobs/:id` 详情（10 秒轮询，08 改为 SSE）；Agent 配置页 `DebugPanel`。
  - 涉及文件：`apps/web/src/features/jobs/*`、`src/pages/{Jobs,JobNew,JobDetail}.tsx`、`src/features/agents/DebugPanel.tsx`（新增）、`src/router.tsx`（修改）。
  - 接口与数据变化：`GET /jobs`、`GET /jobs/:id`。
  - 验证方式：`jobs-query.int-spec.ts`（越权 404）；Playwright `e2e/jobs.spec.ts`、`e2e/debug-run.spec.ts`。
  - 完成证据：待开发
- [ ] DES-010 补充接入（关联 REQ-009.03）
  - 实现方案：`PrismaPlatformQuery` 实现 04 的 `PlatformQueryPort`（`listPublicAgents` 查询 PUBLISHED+PUBLIC；`getJobSummaryForUser` 带 ownerId 条件）；06 删除 Agent 前增加“无 Run”检查。
  - 涉及文件：`packages/database/src/repositories/platform-query.ts`（新增）、`apps/api/src/agents/agents.service.ts`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`platform-query.int-spec.ts`；`agents.int-spec.ts` 增加有 Run 时删除返回 409 的用例。
  - 完成证据：待开发

## 待确认项

1. **重试由业务层驱动**：不使用 BullMQ 自带 attempts，而由 RETRY_WAIT + Outbox 重新投递，便于数据库保留每次尝试与可解释终态；需确认可接受。
2. 冻结保持到验收、配额默认值、调试计费：同 requirements.md。
3. 工具副作用幂等键跨尝试使用参数哈希：同一 Run 内以相同参数重复调用同一工具会被视为同一次调用（对 `image.generate` 可接受，需确认）。
