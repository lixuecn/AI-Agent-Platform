# 13 Jobs 任务大厅、报价与外部调用执行 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 一致性原则：Job、冻结、Run、Outbox 同事务；Orchestrator 是唯一状态推进者；调用前持久化 Invocation 与幂等键；租约续期/Fencing；未知结果不盲目重放（来源：PRD §7.3）。
- 队列：Redis + BullMQ，`packages/contracts/src/queues.ts` 现有 `system-smoke`、`agent-jobs`、`workflow-jobs`，本目录改为 PRD FR-09 的 `agent-dispatch`、`agent-status`（并预留 `artifact-ingest`、`settlement`、`workflow-control`、`agent-health`）（来源：PRD FR-09、现有代码）。
- Worker：`apps/worker/src/main.ts` 已有 BullMQ Worker 与 Redis 探测骨架（来源：01 实现）。
- 可复用：11 报价计算与冻结扩展；12 匹配服务；09 `AgentGateway`、错误分类；33 并发租约；08 凭据解析；03 hold/release；02 会话守卫与 `assertAccessible`（06）；04 幂等租约与取消竞速经验；01 存储驱动、`RateLimiter`。
- 测试命令：`pnpm test`（集成测试连真实 PostgreSQL/Redis，示例服务用 05 的 mock 模式进程）、`pnpm test:e2e`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 数据模型（关联 REQ-001、REQ-002、REQ-004、REQ-011）
  - 实现方案：
    - `Quote`、`QuoteItem`（见 requirements.md），`QuoteItem.priceVersionId` 外键 `agent_pricing`。
    - `Job(id, ownerId, title, description, mode AGENT/AUTO/TEMPLATE, inputRef Json, budgetCredits, quoteId, status, currentRunId?, deadline?, createdAt, updatedAt)`。
    - `Subtask(id, jobId, key, capabilityId, required, depsJson, inputSchemaRef)`；`TaskAssignment(id, subtaskId, runId, agentVersionId, score, reasonJson, status, acceptedAt?)`。
    - `Run(id, jobId, workflowVersionId?, agentVersionId?, status, holdId, startedAt?, finishedAt?, errorCode?, lastEventSeq)`；CHECK 二者恰有一个非空。
    - `NodeRun(id, runId, nodeId, assignmentId, status, inputRef, outputRef?, startedAt?, finishedAt?)`。
    - `AgentInvocation(id, nodeRunId, agentVersionId, idempotencyKey UNIQUE, inputDigest, externalTaskId?, status, deadline, leaseFence BIGINT?, pollCount, nextPollAt?, outcomeJson?, createdAt)`；`(agentVersionId, externalTaskId)` 唯一。
    - `InvocationAttempt(id, invocationId, attemptNo, requestId, statusCode?, errorClass?, errorCode?, latencyMs?, startedAt)`；`(invocationId, attemptNo)` 唯一。
    - `DataConsent(jobId, recipientsJson, fieldsJson, attachmentsJson, confirmedAt)`；`Attachment`（kind INPUT）。
    - `RunEvent(runId, seq, type, payload, createdAt)` 主键 (runId, seq)；`OutboxEvent`、`IdempotencyRecord`。
  - 涉及文件：`schema.prisma`、迁移（新增）。
  - 接口与数据变化：新增上述表。
  - 验证方式：`jobs-constraints.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 状态机（关联 REQ-004）
  - 实现方案：`packages/orchestration/src/state/`：Job、Assignment、Run、NodeRun、Invocation 转移表与 `canTransition`；数据库层 `transition(table, id, from[], to, patch)` 条件更新并在同事务写事件（DES-008）。
  - 涉及文件：`packages/orchestration/{package.json,src/state/*}`（新增）、`packages/database/src/repositories/runs.ts`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`state-machines.spec.ts`、`transition.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 报价与受理（关联 REQ-001、REQ-002、REQ-003、REQ-012、REQ-013）
  - 实现方案：`JobsService.quote`（agent 模式：可执行判定 + inputSchema 校验；auto 模式：12 `MatchingService`；11 `quote` 计算；写 Quote/QuoteItem）；`JobsService.create`（`IdempotencyInterceptor`；校验报价、摘要、版本、价格、接收方；单事务创建全部记录并写 Outbox `node.dispatch`）；`AttachmentsService` 上传、清理、`signedReadUrl(attachmentId, ttl)`（01 存储驱动预签名或 API 代理下载 + HMAC）；配额检查；`retry` 生成新报价。
  - 涉及文件：`apps/api/src/jobs/*`、`apps/api/src/attachments/*`、`apps/api/src/common/idempotency.*`（新增）、`packages/contracts/src/jobs.ts`（新增）。
  - 接口与数据变化：`POST /jobs/quote`、`POST /jobs`、`POST /jobs/:id/retry`、`POST /attachments`。
  - 验证方式：`jobs-quote.int-spec.ts`、`jobs-create.int-spec.ts`、`attachments.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 Outbox 派发器（关联 REQ-005）
  - 实现方案：`apps/worker/src/outbox/dispatcher.ts`：轮询 + `SKIP LOCKED`，按事件类型路由队列，jobId 映射函数 `queueJobId(kind, ids)`；`QueueName` 更新为 PRD 队列名（删除 `agent-jobs`/`workflow-jobs` 常量或标注废弃）。
  - 涉及文件：`apps/worker/src/outbox/*`、`packages/contracts/src/queues.ts`（修改）。
  - 接口与数据变化：队列名变化。
  - 验证方式：`outbox.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-005 dispatch Worker（关联 REQ-006、REQ-008）
  - 实现方案：`apps/worker/src/queues/agent-dispatch.ts`：加载 NodeRun → 10 `acquire` → 写 leaseFence → 持久化 Invocation/Attempt（SENT）→ 09 `invoke`（附件签名 URL、外发确认断言）→ 按 outcome：succeeded（保存输出、投递 artifact-ingest 或直接完成节点）、accepted（WAITING_EXTERNAL，投递 agent-status 延迟任务）、failed（按分类：重试排期 / 终态 / UNKNOWN 核对）；所有写入带 `leaseFence` 条件；10 `release` 在节点终态时调用（异步保留到终态）。
  - 涉及文件：`apps/worker/src/queues/agent-dispatch.ts`、`apps/worker/src/execution/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`dispatch.int-spec.ts`（05 示例服务 mock 进程 + 桩服务模拟 429/401/超时）。
  - 完成证据：待开发
- [ ] DES-006 status Worker（关联 REQ-007）
  - 实现方案：`apps/worker/src/queues/agent-status.ts`：09 `queryStatus` → 更新 pollCount/nextPollAt → 重新排期（BullMQ delay）或终态处理；期限与次数检查；状态查询失败按分类退避。
  - 涉及文件：`apps/worker/src/queues/agent-status.ts`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`status-poll.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-007 取消与恢复（关联 REQ-009、REQ-010）
  - 实现方案：取消：条件更新 + Redis 通知 + Outbox；dispatch/status Worker 在每次发起调用前检查 CANCEL_REQUESTED（参考 04 R1-02：每个 await 后再检查）；恢复器 `apps/worker/src/recovery/*` 扫描三类对象并按 Invocation 状态决定轮询、重放或 UNKNOWN_OUTCOME；冻结释放调用 34/03。
  - 涉及文件：`apps/api/src/runs/*`、`apps/worker/src/recovery/*`（新增）。
  - 接口与数据变化：`POST /runs/:id/cancel`。
  - 验证方式：`cancel.int-spec.ts`、`recovery.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-008 事件写入与通知（关联 REQ-011）
  - 实现方案：`appendRunEvent(tx, runId, type, payload)`：`UPDATE runs SET last_event_seq = last_event_seq + 1 RETURNING` 取序号后插入；事务提交后 `PUBLISH run:<id>`；payload 用 `packages/contracts/src/events.ts` 的 Zod 判别联合约束字段。
  - 涉及文件：`packages/database/src/repositories/run-events.ts`、`packages/contracts/src/events.ts`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`run-events.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-009 查询接口与页面（关联 REQ-014）
  - 实现方案：`JobsController`/`RunsController` 查询（owner 判定）；前端 `/jobs`、`/jobs/new`（inputSchema → 表单渲染：支持 string/number/boolean/enum/textarea，复杂 Schema 退化为 JSON 编辑器）、`/jobs/:id` 基础版。
  - 涉及文件：`apps/web/src/pages/jobs/*`、`apps/web/src/features/jobs/*`（新增）。
  - 接口与数据变化：`GET /jobs`、`GET /jobs/:id`、`GET /runs/:id`。
  - 验证方式：`jobs-query.int-spec.ts`、`e2e/jobs.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. Schema 驱动表单：假设自研轻量渲染（不引入 JSON Schema 表单库），复杂结构用 JSON 编辑器。
2. 见 requirements.md 待确认项。
