# 13 Jobs 任务大厅、报价与外部调用执行 — 设计

## 技术背景

- Monorepo：pnpm 10 + Turborepo，包名 `@agent-studio/*`，Node ≥ 22、TypeScript 6（来源：`AGENTS.md`「技术栈」）。
- 后端 NestJS 12（ESM，导入带 `.js`）、Prisma 7 + `@prisma/adapter-pg` + PostgreSQL 16、ioredis 6 + BullMQ 6；前端 React 19 + React Router 7 + antd 6 + TanStack Query 5；跨端契约用 Zod 4，放在 `packages/contracts`（来源：`AGENTS.md`「技术栈」「目录结构」）。
- `apps/worker` 是 BullMQ 消费进程，已有启动探测、优雅退出与 10 的 `agent-health` 队列（来源：`AGENTS.md`「目录结构」、`apps/worker/src/main.ts`）。
- 包通过 `dist` 被 api、web、worker 引用，改动后先运行 `pnpm turbo build --filter='./packages/*'`（来源：`AGENTS.md`「目录结构」）。
- 一致性原则（来源：PRD §7.3）：Job、冻结、Run、Outbox 同事务；调用前持久化 Invocation 与幂等键；租约续期与 fencing；未知结果不盲目重放。
- 可复用模块（来源：现有代码）：
  - 07 可执行判定 `registry.resolveExecutableVersion`（`packages/database/src/repositories/registry.ts`）；
  - 08 凭据解密 `credentials.resolveForInvocation`、`createEnvKeyWrapper`（`packages/database/src/repositories/credentials.ts`）；
  - 09 网关 `AgentGateway.invoke / queryStatus`、`schemaIssues`、`isIdempotent`（`packages/agent-gateway/src`）；
  - 10 并发租约 `acquireLease / renewLease / releaseLease / releaseReconciledLease / assertFence / expireStaleLeases`（`packages/service-governance/src/leases/leases.ts`）；
  - 11 报价 `pricing.quote / currentFeeRule`、冻结 `credits.hold / release`（`packages/database/src/repositories/{pricing,credits}.ts`）；
  - 12 规则匹配 `MatchingService.match`（`apps/api/src/scheduler/matching/matching.service.ts`）；
  - 01 存储驱动 `createStorageDriver / generateKey`（`packages/agent-runtime/src/storage`）。
- 本机没有 Docker；PostgreSQL 用 Postgres.app，Redis 从源码编译（来源：`AGENTS.md`「本机环境」）。
- 测试命令：`pnpm typecheck && pnpm lint`、`pnpm test`（串行）、`pnpm test:e2e`、`pnpm test:provider`（来源：`AGENTS.md`「常用命令」）。

## 分阶段交付

- 产物下载入库、SSE 推送：[14](../14-realtime-artifacts/requirements.md)。本目录保存产物描述（URL 不对用户展示）并写入 `artifact-ingest` Outbox；节点在同步结果到达时即置 SUCCEEDED，“产物入库后再置 SUCCEEDED”由 14 接管（14 已实现：有产物时节点保持处理中，入库完成后才推进节点与 Run，见 [14 design](../14-realtime-artifacts/design.md) 差异 1–5）。`settlement` 队列只建立队列名，消费者在 16。
- 验收、结算、奖励：[16](../16-acceptance-reviews/requirements.md)。Run 成功后任务进入“待验收”，冻结保持。
- 未知结果的人工核对入口：[18](../18-admin-console/requirements.md)。

## 与原设计的差异

1. **状态机放在 contracts**：转移表与 `canTransition / sourcesOf` 放在 `packages/contracts/src/jobs.ts`，不新建 `packages/orchestration`。前端的状态文案与后端共用同一份枚举；数据库条件更新的来源集合由 `sourcesOf` 计算，规则只定义一次。
2. **事件仓储合并**：`appendRunEvent`、`enqueueOutbox`、`transition`、`lockRun` 与 Run 终态收尾（`failRun / cancelRun / succeedRun / markUnknown`）放在同一个 `packages/database/src/repositories/runs.ts`；事件载荷用 `runEventPayloadSchema`（strict，只含摘要字段）约束，不另建 `events.ts`。
3. **数据库终态保护**：触发器 `forbid_leaving_terminal` 禁止 Run、NodeRun、Invocation 离开终态、Job 离开 COMPLETED；`run_events` 只能追加。
4. **幂等不用拦截器**：幂等记录在受理事务内 `INSERT … ON CONFLICT DO NOTHING`，并发同键在唯一索引上等待首个事务提交后读取首次响应；首个事务失败回滚则由后者执行。失败的请求不留记录。
5. **冻结外键**：`credit_holds.job_id / quote_id` 外键以 `NOT VALID` 添加（不回溯校验 13 之前的历史行）；奖励流水相关外键改由 16 补（已在 [11 design](../11-pricing-rewards/design.md) 记录）。
6. **附件签名密钥**：由 `CREDENTIALS_MASTER_KEY` 经 HKDF 派生（`packages/agent-runtime/src/attachment-url.ts`），API 校验、Worker 签发共用，不新增密钥。只有已受理（用户确认外发）的附件可经签名地址读取。
7. **满载等待计时**：从节点进入 READY 的时间（`node_runs.ready_at`）算起，每 3 秒重新排队，超过 5 分钟失败 `AGENT_SATURATED`。
8. **异步受理后的占用**：受理后把租约延长到执行期限 + 60 秒；轮询以 `poll_count` 条件递增认领，写结果以 Run 行锁 + 调用状态条件更新保证唯一，不再要求 fencing（轮询期间没有在途写请求）。同步调用的结果写入仍以 `assertFence` 为前提。
9. **重试期间的占用**（第 3 轮 N-02 修订）：进入 RETRY_WAIT 时本方没有在途请求。此前尝试确定未执行的释放租约，下次重新获取；可能已执行的（429/503/超时、崩溃重放）保留占用到安全过期，下次尝试以旧 token 原子接管（`takeoverLease`：换新 token、重设短租约、不重新计数）。
10. **配额的“每日”**：按最近 24 小时受理的 Run 数计算；活跃任务为 QUEUED / RUNNING（Job 没有 WAITING_EXTERNAL 状态，对应 Run 处于 RUNNING 期间）。
11. **超过 256 KB 的输出**：Worker 写入对象存储（`outputs/`），节点只保存对象 key。本地驱动需让 API 与 Worker 指向同一目录（`.env.example` 已说明使用绝对路径）。
12. **取消遇到可能已执行**（CR 第 2 轮 B-01）：`runs.cancelRun` 是 API、Worker、恢复器共用的取消收尾；存在 `may_have_executed` 的 RETRY_WAIT 调用时转 UNKNOWN（`CANCEL_OUTCOME_UNKNOWN`）、Run 转 UNKNOWN_OUTCOME，冻结保持，返回实际收尾状态。
13. **退避严格按 `next_retry_at`**（I-01）：提前到达的投递按剩余时间重新排队（去重键带排期时间），不再有提前容差。
14. **续租只延长不缩短**（I-02）：10 的 `renewLease` 改为 `GREATEST(expires_at, 新到期)`；写结果前停心跳并等在途续期结束。
15. **结果不明保留占用**（I-03，对齐 10 REQ-002）：UNKNOWN 不是终态，占用保留到安全过期，之后由恢复器释放；不等待 18 的人工核对，避免服务被长期占满。安全过期 = max(执行期限, `remote_end_at`) + 60 秒（第 3 轮 N-03）。
16. **附件签发锚定首次发送**（I-04）：签发时刻取首个 Attempt 的 `started_at`（首发时写入同一时刻）；原地址不足以覆盖下载且此前可能已执行时不换地址重放，转结果不明（`ATTACHMENT_URL_EXPIRED`）。
17. **凭据告警**（I-05）：401/403（网关 `credentialAlert`）在同步调用与状态查询中统一写结构化告警日志 `alert=AGENT_CREDENTIAL_REJECTED`（含 agentId、版本、invocationId、阶段，不含凭据）；持久化告警与限频由 18 管理后台接入。
18. **重新执行带幂等键**（S-01，第 3 轮 N-04 修订）：`POST /jobs/:id/retry` 必须带 `Idempotency-Key`（作用域 `jobs.retry`）。报价计算在事务外完成；认领幂等键、创建报价、写入响应在同一短事务内提交，崩溃整体回滚，不留“处理中”记录；已完成的同键请求先行重放（原任务已重新受理也返回首次报价）。前端一次重新报价操作沿用同一个键，拿到报价后才换新键（N-08）。
19. **取消的统一保护**（第 3 轮 N-01）：`cancelRun` 在 Run 锁内重查——只从 QUEUED / RETRY_WAIT / CANCEL_REQUESTED 收尾；仍有 SENT / ACCEPTED 调用时不收尾；有 UNKNOWN 或可能已执行的等待重试调用时转 UNKNOWN_OUTCOME。`UNKNOWN_OUTCOME → CANCELLED` 只留给 18 的核对。恢复器加锁后复核仍是 CANCEL_REQUESTED。
20. **远端最晚结束时刻**（第 3 轮 N-03）：`agent_invocations.remote_end_at` 在每次发送时按“发送时刻 + 服务超时”单调推进；不改重试请求的 `timeoutSeconds`（避免请求摘要冲突）。
21. **附件实际签发时刻**（第 3 轮 N-06）：`agent_invocations.attachments_signed_at` 随 SENT 写入本次实际使用的签发时刻，后续重试沿用；旧记录回退到首个 Attempt 的开始时间。
22. **首次调用记录在 Run 锁内创建**（第 3 轮 S-02）：Run 已不在 QUEUED / RETRY_WAIT / RUNNING 时不创建。
23. **恢复器批处理**：待核对占用用 SQL 排除未到安全过期的结果不明记录，按过期时间稳定排序（避免饥饿）。
24. **任务展示**（第 3 轮 N-05）：列表与详情返回 `currentRunStatus`；Job 为 RUNNING 而当前 Run 结果待核对或取消中时，前端显示 Run 的状态。
25. **恢复器对齐 token 的原子条件**（第 4 轮 R4-01）：`alignRetryToken` 在同一事务内锁住占用行，要求占用仍是批次读到的 token 且仍待核对、调用仍是读到的状态与尝试序号、token 只前进；补投使用稳定去重键（R4-05）。
26. **孤立占用**（第 4 轮 R4-02）：待核对查询显式保留没有关联调用的占用（SQL 三值逻辑），非 UUID 的 `invocationId` 按无关联处理并释放；核对释放只把 `STALE_LEASE` 当作正常竞争，成功才计数（R4-06）。
27. **重新报价的并发边界**（第 4 轮 R4-04）：计算失败时再查一次同键已完成记录，存在则重放首次结果；认领时清理旧版本遗留的“处理中”记录，重放只认已写入响应的记录。

## 设计项

- [x] DES-001 数据模型（关联 REQ-001、REQ-002、REQ-004、REQ-011）
  - 实现方案：
    - 表：`quotes`、`quote_items`（`price_version_id` 外键 `agent_pricing`）、`jobs`、`subtasks`、`task_assignments`、`runs`（`hold_id` 唯一外键 `credit_holds`）、`node_runs`、`agent_invocations`（`idempotency_key` 唯一、`(agent_version_id, external_task_id)` 唯一、`lease_fence`）、`invocation_attempts`（`(invocation_id, attempt_no)` 唯一）、`data_consents`、`attachments`、`run_events`（主键 `(run_id, seq)`）、`outbox_events`（`dedup_key` 唯一）、`idempotency_records`（`(user_id, scope, key)` 唯一）。
    - CHECK：报价总额 = 服务费 + 平台费、预算 > 0、Run 序号 ≥ 1、事件序号 ≥ 1、尝试次数 0–3、附件 ≤ 10 MB；Outbox 待投递部分索引。
    - 触发器：终态不可逆、事件只追加。
  - 涉及文件：`packages/database/prisma/schema.prisma`、`packages/database/prisma/migrations/20261221080000_jobs_dispatch/migration.sql`（新增）。
  - 接口与数据变化：新增上述表；`credit_holds` 增加 job / quote 外键。
  - 验证方式：`packages/database/test/jobs-runs.int-spec.ts`（约束部分）。
  - 完成证据：2026-12-21 本机全量通过（typecheck/lint、`pnpm test`、E2E 41 passed、provider 46 passed）：`jobs-runs.int-spec.ts`「TASK-001 数据约束」；迁移 `20261221080000_jobs_dispatch`、`20261221090000_invocation_uncertainty`、`20261222090000_invocation_remote_end`、`20261222091000_attachments_signed_at`。
- [x] DES-002 状态机（关联 REQ-004）
  - 实现方案：`JOB / RUN / NODE_RUN / INVOCATION / ASSIGNMENT_TRANSITIONS` 与 `canTransition / sourcesOf`；`runs.transition(tx, machine, id, to, data, where)` 按 `sourcesOf` 条件更新，可附加 fencing 条件。
  - 涉及文件：`packages/contracts/src/jobs.ts`（新增）、`packages/database/src/repositories/runs.ts`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`packages/contracts/test/state-machines.spec.ts`（穷举）、`jobs-runs.int-spec.ts`（并发终态写入只生效一个）。
  - 完成证据：2026-12-21 本机全量通过（typecheck/lint、`pnpm test`、E2E 41 passed、provider 46 passed）：`state-machines.spec.ts`「REQ-004 状态机」、`jobs-runs.int-spec.ts`「TASK-002 条件状态转移」。
- [x] DES-003 报价与受理（关联 REQ-001、REQ-002、REQ-003、REQ-012、REQ-013）
  - 实现方案：
    - `JobsService.quote`：指定服务（07 判定 + `schemaIssues`）或自动匹配（12，选第一名、其余为候选）；11 计价；总额超过预算或可用积分 422 并给出差额；写 Quote / QuoteItem 与数据接收方（服务、服务方、数据声明、字段、附件）。
    - `JobsService.create`：幂等认领 → 锁报价 → 过期 / 已使用 / 摘要 / 接收方 / 预算 / 版本与价格版本与费率校验 → 锁积分账户计配额 → 创建或回到排队的 Job、冻结、Run、子任务、分配（ACCEPTED）、节点（READY）、外发确认、事件、Outbox → 报价 USED → 提交后发布 `run:<id>` 通知。
    - `retryQuote`：FAILED / CANCELLED 的任务按原服务（或能力）、输入、附件重新报价（报价带 jobId），受理时新建 Run，历史保留。
    - `AttachmentsService`：扩展名白名单 + 魔数（二进制用 file-type，文本要求合法 UTF-8、无 NUL，JSON 可解析）；签名读取只对已受理附件有效。
  - 涉及文件：`apps/api/src/jobs/{jobs.module,jobs.controller,jobs.service,jobs-query.service,attachments.service,digest}.ts`（新增）、`packages/agent-runtime/src/attachment-url.ts`（新增）、`packages/contracts/src/{jobs,errors}.ts`。
  - 接口与数据变化：`POST /jobs/quote`、`POST /jobs`（`Idempotency-Key`）、`POST /jobs/:id/retry`、`POST /attachments`、`GET /attachments/:id/content?exp&sig`。
  - 验证方式：`apps/api/test/jobs-api.int-spec.ts`、`packages/agent-runtime/test/attachment-url.spec.ts`。
  - 完成证据：2026-12-21 本机全量通过（typecheck/lint、`pnpm test`、E2E 41 passed、provider 46 passed）：`jobs-api.int-spec.ts`「REQ-001/002/003/012/013」。
- [x] DES-004 Outbox 派发器（关联 REQ-005）
  - 实现方案：`dispatchOutboxBatch`：`FOR UPDATE SKIP LOCKED` 取到期 PENDING（≤ 50），按主题投递到 `agent-dispatch / agent-status / artifact-ingest / settlement`，jobId = `ob_<outboxId>`；入队 2 秒超时，失败退避 2^n 秒（≤ 60 秒），本批停止；10 次后 FAILED 并记错误日志（告警）。`QueueName` 改为 PRD 队列名并删除未使用的 `agent-jobs / workflow-jobs`。
  - 涉及文件：`apps/worker/src/outbox/dispatcher.ts`（新增）、`packages/contracts/src/queues.ts`。
  - 接口与数据变化：队列名。
  - 验证方式：`apps/worker/test/outbox.int-spec.ts`。
  - 完成证据：2026-12-21 本机全量通过（typecheck/lint、`pnpm test`、E2E 41 passed、provider 46 passed）：`outbox.int-spec.ts`。
- [x] DES-005 dispatch Worker（关联 REQ-006、REQ-008）
  - 实现方案：`dispatchNode`：读取节点与调用 → 创建 Invocation（幂等键 = id）→ 再判可执行 → 10 租约（满载延迟重排、超时失败）→ Run 行锁内检查取消、写 SENT + fence + Attempt + 事件 → 09 调用（只发送确认的接收方与附件签名地址）→ Run 行锁 + `assertFence` 内按结果推进：成功（输出、产物描述、artifact-ingest、释放占用、Run 成功 / 任务待验收）、受理（WAITING_EXTERNAL、延长占用、首个轮询）、失败（可安全重试且未超 3 次 → RETRY_WAIT 并释放占用；永久失败或确定未执行 → 失败并释放冻结；其余 → UNKNOWN_OUTCOME，冻结保持）。
  - 涉及文件：`apps/worker/src/execution/{deps,dispatch,finalize}.ts`、`apps/worker/src/queues/execution.ts`、`apps/worker/src/{main,config}.ts`。
  - 接口与数据变化：Worker 环境变量 `AGENT_DISPATCH_CONCURRENCY`、`AGENT_STATUS_CONCURRENCY`、`CREDENTIALS_MASTER_KEY`、`PUBLIC_API_BASE_URL`、存储配置。
  - 验证方式：`apps/worker/test/execution.int-spec.ts`（桩 Agent：同步成功、429×2 后成功、401、超时不幂等、附件、满载、fencing）。
  - 完成证据：2026-12-21 本机全量通过（typecheck/lint、`pnpm test`、E2E 41 passed、provider 46 passed）：`execution.int-spec.ts`「REQ-006」「REQ-006.01」、`execution-cr.int-spec.ts`；已知遗留 R4-03（task.md「CR 记录」）。
- [x] DES-006 status Worker（关联 REQ-007）
  - 实现方案：`pollInvocation`：按序号认领 → 期限 / 次数检查 → `queryStatus` → 成功 / 服务方报告失败或取消 → 终态；地址或凭据失效 → 结果不明；仍在执行或查询暂时失败 → 退避后投递下一次。
  - 涉及文件：`apps/worker/src/execution/status.ts`。
  - 接口与数据变化：无。
  - 验证方式：`execution.int-spec.ts`（RUNNING×3 后成功、查询 4 次；期限超时 UNKNOWN_OUTCOME）。
  - 完成证据：2026-12-21 本机全量通过（typecheck/lint、`pnpm test`、E2E 41 passed、provider 46 passed）：`execution.int-spec.ts`「REQ-007 异步轮询」、`execution-cr.int-spec.ts`「异步轮询写回 fencing」。
- [x] DES-007 取消与恢复（关联 REQ-009、REQ-010）
  - 实现方案：
    - 取消：QUEUED / RETRY_WAIT 直接取消并释放冻结；RUNNING / WAITING_EXTERNAL → CANCEL_REQUESTED，Worker 在发起调用前（Run 行锁内）检查，已发出的请求等结束、异步任务查询到外部终态后以取消收尾；终态与结果待核对返回 409。
    - 恢复（每 15 秒）：过期租约转待核对后按调用状态处理（发出未果：支持幂等且未用尽 → 同键重放；否则 UNKNOWN_OUTCOME）；补投丢失的派发与轮询；收尾无在途调用的取消；过期报价、幂等记录、孤儿附件清理。
  - 涉及文件：`apps/api/src/jobs/jobs.service.ts`（`cancel`）、`apps/worker/src/execution/recovery.ts`（新增）。
  - 接口与数据变化：`POST /runs/:id/cancel`。
  - 验证方式：`jobs-api.int-spec.ts`（取消）、`execution.int-spec.ts`（轮询期间取消、重试等待期间取消、恢复）。
  - 完成证据：2026-12-21 本机全量通过（typecheck/lint、`pnpm test`、E2E 41 passed、provider 46 passed）：`execution.int-spec.ts`「REQ-009」「REQ-010」、`execution-cr.int-spec.ts`「第 3 轮」「第 4 轮」。
- [x] DES-008 事件写入与通知（关联 REQ-011）
  - 实现方案：`appendRunEvent`：`UPDATE runs SET last_event_seq = last_event_seq + 1 RETURNING` 后插入；载荷 strict 校验；API 提交后 `PUBLISH run:<id> <lastSeq>`（失败只记日志）。
  - 涉及文件：`packages/database/src/repositories/runs.ts`、`apps/api/src/jobs/jobs.service.ts`。
  - 接口与数据变化：无。
  - 验证方式：`jobs-runs.int-spec.ts`（并发 100 个事件序号 1–100；非法载荷回滚无空洞）。
  - 完成证据：2026-12-21 本机全量通过（typecheck/lint、`pnpm test`、E2E 41 passed、provider 46 passed）：`jobs-runs.int-spec.ts`「TASK-003 事件序号与 Outbox」、`state-machines.spec.ts`「REQ-011 事件载荷」。
- [x] DES-009 查询接口与页面（关联 REQ-014）
  - 实现方案：`GET /jobs`（关键词、状态、服务、时间、游标）、`GET /jobs/:id`、`GET /runs/:id`（节点、调用与尝试、费用、事件），非本人 404；前端 `/jobs`、`/jobs/new`（按 inputSchema 渲染 string / number / boolean / enum，复杂结构用 JSON 编辑）、`/jobs/:id`（状态、费用、事件、取消、重新执行；未结束时 3 秒刷新）。
  - 涉及文件：`apps/api/src/jobs/jobs-query.service.ts`、`apps/web/src/features/jobs/{api,labels,QuoteConfirm}.ts(x)`、`apps/web/src/pages/jobs/{JobList,NewJob,JobDetail}.tsx`（新增）、`apps/web/src/{router,navigation}.ts(x)`。
  - 接口与数据变化：`GET /jobs`、`GET /jobs/:id`、`GET /runs/:id`。
  - 验证方式：`jobs-api.int-spec.ts`（查询）、`apps/web/e2e/jobs.spec.ts`。
  - 完成证据：2026-12-21 本机全量通过（typecheck/lint、`pnpm test`、E2E 41 passed、provider 46 passed）：`jobs-api.int-spec.ts`「REQ-014 查询」、`job-status-tag.spec.ts`、`e2e/jobs.spec.ts`。

## 待确认项

1. Schema 驱动表单：自研轻量渲染（不引入 JSON Schema 表单库），复杂结构用 JSON 编辑器（假设，已按此实现）。
2. 见 requirements.md 待确认项。

## 后续修复验收

- [x] **取消后迟到的正文**。Run 快照只返回 SUCCEEDED 节点的正文。RESULT_AFTER_CANCEL 的正文留在数据库，接口返回 null，入库中的正文也暂不展示。取消前已成功的子节点仍可查看。
- 2026-12-23 API 集成测试 `delivery.int-spec.ts`、`jobs-api.int-spec.ts` 和两组 acceptance 用例共 56 项通过。Worker 的 `reconcile.int-spec.ts` 和 `workflow-run.int-spec.ts` 按 `取消|R2-S03` 筛选，15 项通过，44 项未运行，覆盖核对成功后释放冻结及部分交付结算。

## 长任务支持（2026-12-25，用户决定）

上限配置见 [07](../07-agent-registry/design.md#长任务支持2026-12-25用户决定)，接口测试见 [09](../09-agent-gateway/design.md#长任务支持2026-12-25用户决定)。

- 执行期限：`JOB_LIMITS.maxDeadlineMs` 由 30 分钟改为硬上限 24 小时。单节点任务的期限 = 版本超时秒数（发布时已按部署配置校验），不再被 30 分钟截断。工作流的总期限仍受 15 的 `WORKFLOW_MAX_TIMEOUT_MS` 约束，见 15 后续事项。
- 轮询：去掉“最多 200 次”（`JOB_LIMITS.maxPolls`），只按执行期限停止。间隔沿用 `pollDelayMs`：从服务方的 pollAfterMs 开始每次乘 1.5，限制在 1–60 秒；24 小时任务约 1440 次查询。
- 到期处理不变：超过期限仍未完成 → 结果不明（UNKNOWN_OUTCOME），按 PRD §8.7、AT-16 核对或人工处理，不重复派单或扣费。
- 远程取消不在本次范围：PRD §8 把取消接口列为 P1，平台目前没有调用取消地址。记为后续事项。
- 状态（2026-12-25）：已实现并通过本机全量测试与真实服务验证，证据见 [task.md](task.md) LT-13；Codex CR 第 1 轮不通过（8 项已修复），第 2 轮通过（2026-12-25），记录见 [09 task.md](../09-agent-gateway/task.md#长任务支持-cr-记录)。
