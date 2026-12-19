# 07 任务中心与异步执行 — 需求

来源：[PRD](../../docs/AI-Agent-Platform-PRD.md) §4.1、§4.4（Job/Run 状态机）、FR-02（调试 Run）、FR-04、FR-05（持久化产物、用量、事件）、FR-07、§7.3（任务派发一致性）、§8（jobs、runs、tool_calls、run_events、artifacts、outbox_events）、§9、§9.1、AT-04–AT-08、AT-11、AT-16、AT-17。

## 目标

打通“提交任务 → 冻结积分 → Outbox 可靠投递 → BullMQ → Worker 取得租约 → Agent Runtime 执行 → 事件/产物/用量落库 → 终态与积分处理”的异步闭环，并保证幂等、可恢复、可取消、有限重试。

## 用户

普通用户（创建、查看、取消、重跑任务）；Agent 开发者（调试 Run）；系统（派发器、Worker、恢复器）。

## 范围

- 任务创建（执行方式：指定 Agent）、附件上传、预算估算、配额、幂等。
- Job/Run 状态机、Outbox 派发、`agent-jobs` 队列、Worker 执行、租约与恢复、重试、取消、重跑。
- 调试 Run（Agent 草稿配置）。
- Run 事件持久化（序号分配、提交后通知）、产物与工具调用记录持久化。
- 任务列表、任务详情、Run 详情接口与基础页面。

## 非目标

- 自动匹配执行方式（见 [11](../11-agent-market-matching/requirements.md)）、预置工作流执行方式与 `workflow-jobs` 队列（见 [09](../09-workflow-templates/requirements.md)）。
- SSE 推送、断线补偿、实时运行图、日志筛选、产物预览与下载（见 [08](../08-realtime-events-artifacts/requirements.md)）。
- 验收、评价、结算、重做申请（见 [10](../10-acceptance-reviews/requirements.md)）。
- 管理端受控重试与告警界面（见 [13](../13-admin-console/requirements.md)）。

## 需求

### REQ-001 创建任务

- REQ-001.01 参数与校验
  - 业务规则：标题 1–100 字符；描述 1–10000 字符；类别可选（字典）；执行方式 `agent`（本目录）；agentId 必填，agentVersion 缺省为当前发布版本；预算 `budgetCredits` 为正整数，≥ 1 且 ≤ 可用积分；附件 ID 0–5 个，必须是当前用户上传且未被使用的附件；输出要求为 ≤ 4 KB 的 JSON 对象。Agent 须通过 [06 REQ-005](../06-agent-management/requirements.md) 可运行判定。
  - 触发条件：已登录用户 `POST /api/v1/jobs`，请求头必须带 `Idempotency-Key`（1–100 字符）。
  - 预期结果：同一数据库事务内创建 Job（QUEUED）、Run（QUEUED，固定 Agent 版本）、积分冻结（[03 REQ-002](../03-credits/requirements.md)）、Outbox 事件；HTTP 202 返回 `{jobId, runId, status, heldCredits, eventsUrl}`（PRD §9.1）。
  - 异常边界：缺少幂等键 400；余额不足 402 `INSUFFICIENT_CREDITS` 且无任何记录、无入队（AT-04）；Agent 不可运行 422 并返回原因码；未登录 401。
  - 验收条件：集成测试断言事务内 4 类记录同时存在；余额不足时 4 类记录均不存在；受理接口 P95 ≤ 1 s（本地测试环境，PRD §10）。
- REQ-001.02 幂等
  - 业务规则：幂等键按用户隔离，保留 24 小时；同一键 + 相同请求体返回首次响应；同一键 + 不同请求体返回 409 `IDEMPOTENCY_MISMATCH`；并发同键请求只有一个创建成功，其余返回相同结果。
  - 验收条件：并发 10 个同键请求只产生 1 个 Job 和 1 份冻结（AT-05）。
- REQ-001.03 预算估算：`POST /api/v1/jobs/estimate {agentId, agentVersion?}` 返回 Agent 参考积分、当前可用积分、配额剩余（今日可提交数、并发运行上限）。验收：返回值与 Agent 版本和账户一致。
- REQ-001.04 配额：每用户同时处于 QUEUED/RUNNING 的任务数 ≤ `USER_MAX_ACTIVE_JOBS`（默认 5），每日创建数 ≤ `USER_MAX_DAILY_JOBS`（默认 100）；超出返回 429 `QUOTA_EXCEEDED`。验收：第 6 个活跃任务被拒绝。
- REQ-001.05 附件上传：`POST /api/v1/attachments`（multipart），单文件 ≤ 10 MB，类型白名单（txt、md、csv、json、pdf、png、jpg、webp），按魔数校验；记录为 INPUT 类产物，归属当前用户；24 小时内未关联任务的附件可被清理。验收：伪装类型被拒绝；他人附件 ID 用于创建任务时返回 400。

### REQ-002 状态机

- 业务规则：Job：QUEUED → RUNNING → REVIEWING（成功，待验收）/ FAILED / CANCELLED；FAILED/CANCELLED 可通过重跑回到 QUEUED（新 Run）。Run：QUEUED → RUNNING → SUCCEEDED / FAILED / CANCELLED；RUNNING → RETRY_WAIT → RUNNING；RUNNING/QUEUED/RETRY_WAIT → CANCEL_REQUESTED → CANCELLED。终态不可再转移；状态变化只由服务端按事件推进，使用条件更新（`WHERE status IN (...)`）防止并发覆盖。前端显示中文状态。队列内部状态不等同于业务状态。
- 验收条件：单元测试穷举状态转移表，非法转移被拒绝；集成测试并发两个终态写入只有一个生效。

### REQ-003 Outbox 可靠投递

- 业务规则：派发器轮询 PENDING 的 Outbox 事件（`FOR UPDATE SKIP LOCKED`，每批 ≤ 50），投递到 BullMQ `agent-jobs`，队列 jobId = runId（BullMQ 去重）；载荷只含 runId、jobId、agentVersionId、attempt 等标识（不含密钥、长文本）；投递成功标记 DISPATCHED；失败重试（指数退避，最多 10 次后标记 FAILED 并告警日志）。多实例派发器不会重复投递同一事件。
- 验收条件：集成测试：Redis 暂停时 Outbox 保持 PENDING，恢复后自动投递；两个派发器并行运行时每个 Run 只入队一次。

### REQ-004 Worker 执行

- REQ-004.01 租约：Worker 领取任务后用条件更新取得 Run 租约（lease_owner、lease_expires_at = now + 30 s），每 10 秒续约；未取得租约（已被其他 Worker 持有或 Run 已终态）则丢弃该队列任务。验收：同一 Run 被投递两次时只执行一次（AT-08）。
- REQ-004.02 执行：执行前重新做可运行判定（版本已固定，校验模型/工具仍可用）；构建 [05](../05-agent-runtime/requirements.md) 运行上下文：预算 = 本 Run 冻结额，用量写入 `usage_records`，工具调用经 [04 网关](../04-tool-registry/requirements.md)；Run → RUNNING、Job → RUNNING。成功：Run SUCCEEDED、保存输出引用、Job REVIEWING（冻结保持到验收）。验收：模拟模型下任务从 QUEUED 到 REVIEWING，产物与用量落库。
- REQ-004.03 并发与限流：Worker 并发 `WORKER_CONCURRENCY`（默认 10）；每用户同时 RUNNING 的 Run ≤ `USER_MAX_CONCURRENT_RUNS`（默认 3），超出时延迟 5 秒后重新排队（不计失败）；每个模型供应商每分钟请求数 ≤ 配置值（Redis 计数），超出时延迟重试。验收：批量提交 20 个任务时同时 RUNNING 数不超过配置（FR-07）。
- REQ-004.04 失败与重试：可重试错误（[05 REQ-005](../05-agent-runtime/requirements.md)）→ Run RETRY_WAIT，指数退避（5 s、20 s）重试，最多 3 次执行（含首次）；不可重试或用尽 → Run FAILED、Job FAILED，记录错误码与可公开摘要，释放冻结（[03 REQ-003.02](../03-credits/requirements.md)：平台侧故障不计费）。有副作用的工具调用不因重试重复执行（幂等）。验收：模拟模型连续返回 429 时共执行 3 次后 FAILED（AT-07）；返回 401 时只执行 1 次即 FAILED；失败后冻结释放。

### REQ-005 取消

- 业务规则：`POST /api/v1/runs/:id/cancel`（owner）：QUEUED/RETRY_WAIT 的 Run 直接 CANCELLED 并释放冻结；RUNNING 的 Run 置 CANCEL_REQUESTED 并通过 Redis 通知 Worker，Worker 中止运行时（不再发起新的模型/工具调用），记录已发生用量，Run/Job → CANCELLED，按已消耗计费后释放剩余（AT-11）。终态 Run 取消返回 409。
- 验收条件：集成测试在工具执行期间取消，取消后无新的模型调用记录，冻结释放金额 = 冻结额 − 已消耗。

### REQ-006 恢复

- 业务规则：恢复器每 15 秒扫描租约过期的 RUNNING/CANCEL_REQUESTED Run：CANCEL_REQUESTED → CANCELLED；RUNNING 且尝试次数未用尽 → RETRY_WAIT 并通过 Outbox 重新投递；已用尽 → FAILED（错误码 `WORKER_LOST`）并输出告警日志。重新执行时依靠幂等键避免重复产物、重复用量与重复工具副作用。
- 验收条件：集成测试在执行中强制终止 Worker 进程，新 Worker 启动后 Run 被恢复执行或进入可解释终态；积分只结算/释放一次、产物不重复（AT-08）。关闭浏览器不影响任务执行（AT-06，服务端执行天然满足，E2E 验证重新进入后可见终态）。

### REQ-007 调试 Run

- 业务规则：`POST /api/v1/agents/:id/test {input, budgetCredits}`（owner），使用当前草稿配置（完整校验通过）创建 kind=DEBUG 的 Run：配置快照存入 Run，不创建 Job；同样冻结积分、计量用量、走队列与 Worker；结果只在调试面板显示，标注“调试”，不进入任务列表与交付流程；调试 Run 结束即按实际消耗结算。
- 验收条件：集成测试：调试 Run 完成后积分按消耗结算，任务列表中不出现；编辑草稿不影响进行中的调试 Run。Agent 配置页调试面板 E2E：输入文本后看到模型输出（模拟模型）。

### REQ-008 事件持久化

- 业务规则：Run 内每个事件分配严格递增的 sequence（从 1 开始），`(run_id, seq)` 唯一；事件包含 eventId（`<runId>-<seq>`）、type、runId、jobId、nodeId?、timestamp、data（PRD §9.2）；状态类事件（run.queued、run.started、run.retrying、run.succeeded、run.failed、run.cancelled）与状态更新在同一事务写入；事务提交后发布 Redis 通知供 SSE 使用。高频 delta 事件已由运行时合并（[05 REQ-006](../05-agent-runtime/requirements.md)）。
- 验收条件：并发写同一 Run 的 100 个事件，序号 1–100 无空洞无重复。

### REQ-009 产物与工具调用记录

- REQ-009.01 产物：工具产生的产物写入 `artifacts`（run_id、owner_id = 任务 owner、storage_key、kind OUTPUT、mimeType、filename、size、sha256、simulated）并发出 `artifact.created`；重跑产生新 Run 的新产物，不覆盖已有产物。验收：重跑后原 Run 的产物仍可查询。
- REQ-009.02 工具调用：实现 [04 REQ-002.06](../04-tool-registry/requirements.md) 的记录器与幂等存储，写入 `tool_calls`（node_run_id?、run_id、tool_id、idempotency_key 唯一、status、参数摘要、结果摘要、耗时、用量）。验收：同一幂等键二次调用返回已记录结果。
- REQ-009.03 `platform.query` 真实实现：基于 Prisma 实现 [04 REQ-003.03](../04-tool-registry/requirements.md) 的端口。验收：跨用户查询返回未找到。

### REQ-010 重跑

- 业务规则：`POST /api/v1/jobs/:id/retry`（owner，需 `Idempotency-Key`）仅允许 FAILED、CANCELLED 的 Job；创建新 Run（attempt_group + 1，沿用原 Agent 版本，或请求中显式指定新版本）、新冻结、Outbox；Job → QUEUED；原 Run 与产物保留（FR-04）。REVIEWING 状态的重做由 [10](../10-acceptance-reviews/requirements.md) 处理。
- 验收条件：重跑后 Job 下有 2 个 Run，第一个 Run 记录不变；REVIEWING 状态调用返回 409。

### REQ-011 查询与页面

- REQ-011.01 任务列表：`GET /api/v1/jobs?keyword&status&from&to&page&pageSize` 只返回本人任务。验收：用户 A 看不到用户 B 的任务。
- REQ-011.02 任务详情：`GET /api/v1/jobs/:id` 返回任务 ID、标题、描述、执行版本、状态、开始/结束时间、Run 列表、当前 Run 用量与积分、产物列表、失败错误摘要。非 owner 返回 404（AT-16）。
- REQ-011.03 Run 详情：`GET /api/v1/runs/:id` 返回状态、尝试次数、版本、用量明细、工具调用摘要（脱敏）、错误摘要。非 owner 返回 404。
- REQ-011.04 页面：`/jobs`（列表与筛选）、`/jobs/new`（填写、选择 Agent、预算估算、附件上传、确认提交，提交按钮防重复，失败时显示原因）、`/jobs/:id`（基础详情：状态、Run 列表、取消、重跑、产物列表、错误摘要；实时部分见 08）、Agent 配置页调试面板。
- 验收条件：E2E：创建任务 → 列表出现 → 详情页最终显示“待验收”（模拟模型）→ 取消/重跑路径各一次。

## 待确认项

1. Job 的 DRAFT 状态：PRD 状态机包含 DRAFT，本目录假设 MVP 直接以 QUEUED 创建，不提供任务草稿。
2. 成功后冻结处理：假设冻结保持到验收后结算（PRD §4.1“验收后结算”），期间剩余预算不可用；是否在执行完成时先释放未消耗部分需确认。
3. 配额默认值（活跃 5、每日 100、并发 3）、重试退避间隔、幂等键保留期（24 小时）。
4. 调试 Run 的计费：假设与正式任务相同按用量扣积分。
