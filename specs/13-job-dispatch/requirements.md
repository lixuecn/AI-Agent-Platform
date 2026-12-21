# 13 Jobs 任务大厅、报价与外部调用执行 — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) §1.4（Job、Subtask、Assignment、Run、Invocation、Attempt、Credit Hold）、§4.2（Job 执行闭环）、§4.4（Job/Assignment/Run/Node Run/Invocation 状态机）、FR-07（Jobs P0）、FR-08（报价快照、换 Agent 规则）、FR-09（BullMQ、Outbox、租约、轮询、重试、取消）、FR-14（报价确认与冻结）、§7.3（运行一致性）、§8.5、§8.7（异步与错误处理）、§10（jobs、quotes/quote_items、subtasks、task_assignments、runs、node_runs、agent_invocations、invocation_attempts、run_events、outbox_events）、§11.2（报价与任务确认）、AT-10–AT-18、AT-29、AT-30。

## 目标

打通“发布任务 → 匹配与报价 → 确认数据外发与预算 → 事务受理（Job、Run、冻结、Outbox）→ 派发 → 网关调用外部 Agent（同步或异步轮询）→ 结果保存 → 待验收”的闭环，保证幂等、可恢复、可取消、并发受控，未知结果不盲目重放、不重复收费。

## 用户

任务发布者；系统（派发器、dispatch/status Worker、恢复器）；管理员（未知结果核对入口见 [18](../18-admin-console/requirements.md)）。

## 范围

- 执行方式：指定 Agent、自动匹配（单能力）；模板方式由 [15](../15-workflow-orchestration/requirements.md) 扩展。
- 报价：`POST /jobs/quote` 生成报价快照（版本、价格、平台费、数据接收方、有效期、输入摘要）。
- 受理：`POST /jobs` 确认报价，原子创建 Job、Run、Subtask、Assignment、NodeRun、冻结与 Outbox；幂等。
- 附件上传与单对象短期授权读取。
- 状态机（Job、Assignment、Run、NodeRun、Invocation）。
- Outbox 派发；队列 `agent-dispatch`、`agent-status`。
- 调用执行：并发租约（10）、Invocation 与 Attempt 持久化、网关调用（09）、同步结果、异步受理与轮询、错误分类与有限重试、未知结果。
- 取消（协作式）、Worker 崩溃恢复与核对、配额。
- 事件持久化（序号）、任务列表/详情/发布页基础版本。

## 非目标

- SSE 推送、产物下载入库与预览（见 [14](../14-realtime-artifacts/requirements.md)；本目录保存产物描述并投递 artifact-ingest）。
- 多节点工作流编排与 `workflow-control` 队列（见 [15](../15-workflow-orchestration/requirements.md)）。
- 验收、结算、评价、重做（见 [16](../16-acceptance-reviews/requirements.md)）。
- 手动邀请与开发者接受/拒绝（P1，见 [22](../22-manual-assignment/requirements.md)）；Webhook（P1，[20](../20-agent-webhooks/requirements.md)）；熔断与故障切换（P1，[21](../21-circuit-breaker-failover/requirements.md)）；AI Planner（P1，[23](../23-planner-dynamic-matching/requirements.md)）。
- 公开任务大厅（见待确认项 1）。

## 需求

### REQ-001 报价

- REQ-001.01 请求：`POST /api/v1/jobs/quote {title(1–100), description(1–10000), mode:"agent"|"auto", agentId?, agentVersion?, requiredCapabilities[]?, input, attachments[]?, budgetCredits, deadline?}`（已登录、状态正常）。`agent` 模式校验指定版本可执行且 input 通过其 inputSchema；`auto` 模式调用 [12 规则匹配](../12-market-matching/requirements.md)，选第一名并返回其余候选供替换。
- REQ-001.02 报价快照：`quotes(id, ownerId, inputDigest, budgetCredits, platformFee, total, feeRuleVersion, expiresAt=now+15min, status ACTIVE/USED/EXPIRED)` 与 `quote_items(quoteId, subtaskKey, capabilityId, agentVersionId, priceVersionId, serviceCredits, reason)`；返回 `{quoteId, expiresAt, assignments[{agentId, version, serviceCredits, reason}], platformFeeCredits, quotedTotalCredits, dataRecipients[{agentId, developerName, dataPolicy, fields, attachments}], requiresConfirmation:true}`（PRD §11.2）。
- 异常边界：总额 > 预算或 > 可用积分返回 422 并给出差额；无候选返回 422 `NO_MATCHING_AGENT` 与过滤原因统计，不虚构候选；指定 Agent 不可执行返回 422 与原因码。
- 验收条件：集成测试：报价金额 = 34 报价计算结果；无候选不生成报价；报价不冻结积分、不创建 Job。

### REQ-002 确认与受理

- REQ-002.01 请求：`POST /api/v1/jobs {quoteId, budgetCredits, confirmedDataRecipients[]}`，必须带 `Idempotency-Key`。
- REQ-002.02 校验：报价属于本人、ACTIVE 且未过期；输入摘要与报价一致；每个报价项的版本仍可执行、价格版本未变；confirmedDataRecipients 与报价的 dataRecipients 完全一致；budgetCredits ≥ 报价总额且 ≤ 可用积分；配额（REQ-012）。任一变化要求重新报价，不隐式替换（PRD FR-07、§11.2）。
- REQ-002.03 事务：同一数据库事务创建 Job（QUEUED）、Run（QUEUED）、Subtask（每个报价项一个）、Assignment（P0 自动接单直接 ACCEPTED，记录评分与原因）、NodeRun（PENDING/READY）、冻结（11 扩展：关联 jobId/runId/quoteId，金额 = budgetCredits）、Outbox 事件、数据外发确认记录（接收方、字段、附件、时间）；报价标记 USED；HTTP 202 返回 `{jobId, runId, status:"QUEUED", heldCredits, eventsUrl}`。
- REQ-002.04 幂等：键按用户隔离保留 24 小时；同键同请求体返回首次响应；同键不同请求体 409；并发同键只创建一份（PRD AT-11）。
- 异常边界：报价过期 410 `QUOTE_EXPIRED`；版本或价格变化 409 `QUOTE_STALE`；接收方不一致 422 `DATA_CONSENT_MISMATCH`；余额不足 402。
- 验收条件：事务内所有记录同时存在或同时不存在；过期报价被拒绝；并发 10 个同键请求只产生 1 个 Job 和 1 份冻结；受理 P95 ≤ 1 s（本地，PRD §12.3）（AT-10、AT-11）。

### REQ-003 附件

- 业务规则：`POST /api/v1/attachments`（multipart）单文件 ≤ 10 MB，类型白名单（txt、md、csv、json、pdf、png、jpg、webp），魔数校验；归属当前用户；24 小时未关联任务可清理。只有在报价中列出且被用户确认的附件才会发送给外部 Agent：发送方式为单对象、短期（≤ 15 分钟）签名读取 URL，不发送平台用户 Token（PRD §8.3）。
- 验收条件：未确认的附件不出现在网关请求中（AT-29）；他人附件 ID 用于报价返回 400；签名 URL 过期后访问失败。

### REQ-004 状态机

- 业务规则（PRD §4.4）：
  - Job：DRAFT（P0 不持久化草稿，见待确认 2）→ QUOTED（以报价表示）→ QUEUED → RUNNING → REVIEWING → COMPLETED；异常 FAILED / CANCELLED / DISPUTED。
  - Assignment：PROPOSED → ACCEPTED → DISPATCHED；DECLINED / EXPIRED / CANCELLED（P0 自动 ACCEPTED）。
  - Run：QUEUED → RUNNING → SUCCEEDED；WAITING_EXTERNAL、RETRY_WAIT、CANCEL_REQUESTED；终态 FAILED / CANCELLED；UNKNOWN_OUTCOME 需核对后转终态。
  - NodeRun：PENDING → READY → RUNNING → SUCCEEDED / FAILED / SKIPPED / CANCELLED；WAITING_EXTERNAL。
  - Invocation：PREPARED → SENT → ACCEPTED / PENDING → SUCCEEDED / FAILED；UNKNOWN。
  - 终态不可逆，迟到结果不回退终态；状态转换用条件更新；新 Run、Attempt、Assignment 不覆盖历史。
- 验收条件：单元测试穷举转移表；并发两个终态写入只有一个生效；终态后的迟到成功结果只记录为观测，不改变状态。

### REQ-005 Outbox 与队列

- 业务规则：派发器 `FOR UPDATE SKIP LOCKED` 批量读取 PENDING Outbox（≤ 50），投递到对应队列（`agent-dispatch`、`agent-status`、`artifact-ingest`、`settlement`）；队列 jobId 为无分隔歧义的稳定映射（如 `inv_<invocationId>_a<attemptNo>`），数据库唯一业务键是最终幂等保障；载荷只含 ID 与版本引用（不含输入正文、凭据）；失败指数退避，10 次后 FAILED 并告警。初始并发：dispatch 5、status 5（每 Worker，可配置）（PRD FR-09）。
- 验收条件：Redis 暂停时 Outbox 保持 PENDING，恢复后投递；两个派发器并行时每条只入队一次；载荷快照不含输入正文与凭据。

### REQ-006 调用执行

- REQ-006.01 领取与租约：dispatch Worker 读取 NodeRun 与 Invocation，向 10 获取 Agent 并发租约（返回 fencing token）；满载时延迟重新排队（有期限等待，超时 → NodeRun FAILED `AGENT_SATURATED`，按规则释放费用）；以条件更新把 token 写入 Invocation（`lease_fence`），旧 token 的写入被拒绝。
- REQ-006.02 持久化后调用：调用前持久化 Invocation（idempotency_key = invocationId，input_digest、deadline）与 Attempt（attempt_no、request_id）为 SENT，再调用 09 网关；网关请求的 Idempotency-Key 在所有尝试中保持不变（PRD §7.3、§8.7）。
- REQ-006.03 同步成功：保存 output（文本 ≤ 256 KB 存库，超出转对象存储）与产物描述（产物 URL 交给 14 的 artifact-ingest，入库前不对用户可见）；Invocation SUCCEEDED、NodeRun SUCCEEDED（存在产物时等待 14 入库完成后再置 SUCCEEDED，见 14）；单节点 Run → SUCCEEDED，Job → REVIEWING，冻结保持到验收（PRD §4.4：Run 成功不代表已验收）。
- REQ-006.04 异步受理：保存 externalTaskId，Invocation ACCEPTED、NodeRun WAITING_EXTERNAL，释放 Worker slot 但保留 Agent 并发占用；按 pollAfterMs（夹在 1–60 s）投递 `agent-status` 延迟任务。
- 验收条件：集成测试（05 示例服务 mock 模式）：同步调用从 QUEUED 到 REVIEWING；异步调用受理后 Worker 不阻塞、占用保持，轮询至 SUCCEEDED（AT-13、AT-14）；不同 Worker 的旧 token 写入被拒绝（AT-17）。

### REQ-007 异步轮询

- 业务规则：`agent-status` Worker 用注册的 statusUrlTemplate 查询；RUNNING/ACCEPTED → 按退避（pollAfterMs 建议值与平台上下限、指数增长上限 60 s）重新排期；SUCCEEDED/FAILED/CANCELLED → 进入终态处理；遵守最大查询次数（默认 200）与总期限（版本 timeoutSeconds 与平台上限较小者），超期 → Invocation UNKNOWN、Run UNKNOWN_OUTCOME；不得用长时间睡眠占用 Worker（PRD FR-09）。查询请求失败按 REQ-008 分类，查询失败不等于任务失败。
- 验收条件：桩服务返回 RUNNING 3 次后 SUCCEEDED，最终成功且查询次数 = 4；总期限超时进入 UNKNOWN_OUTCOME；轮询期间重启 Worker 不丢失进度。

### REQ-008 错误、重试与未知结果

- 业务规则（PRD §8.7、FR-09）：
  - 最多 3 次网络尝试（含首次），指数退避 + 抖动；只在安全时重试：网关分类 RETRYABLE 且有明确未受理证据，或 Agent 声明 `idempotencySupported` 且使用同一幂等键；
  - FAILED_PERMANENT（400/401/403/404/410/422）→ NodeRun FAILED，不重试；401/403 额外标记凭据告警；
  - CONFLICT（409）→ 先核对同键状态，不新建键；
  - UNKNOWN / PROTOCOL_ERROR：支持幂等或状态查询时用同键查询或重放核对；否则 Invocation UNKNOWN、Run UNKNOWN_OUTCOME，冻结保持，进入人工核对（18），不自动切换 Agent、不重复收费；
  - legacy-messages 协议的不明结果默认不自动重试。
  - 技术重试不产生额外用户费用（11）。
- 验收条件：429 两次后成功：共 3 次尝试且成功；401：1 次尝试即 FAILED；超时且 Agent 不支持幂等：不重试，进入 UNKNOWN_OUTCOME，冻结未结算（AT-15、AT-16）。

### REQ-009 取消

- 业务规则：`POST /api/v1/runs/:id/cancel`（owner）：QUEUED/RETRY_WAIT → CANCELLED 并释放冻结；RUNNING/WAITING_EXTERNAL → CANCEL_REQUESTED：停止后续调度，不再发起新调用；已发出的同步请求等待其结束；外部不支持取消的异步任务继续核对到终态，界面诚实标注“服务方可能仍在执行”；最终 Run CANCELLED，按 FR-14 规则（未交付不收费）释放冻结，已交付但用户取消的结果不计费（见待确认 3）。终态 Run 取消返回 409（PRD FR-09、AT-30）。RETRY_WAIT 期间若此前尝试可能已被服务方执行（429/503/超时等），取消后不再发起调用、无法核实，按 REQ-008 转 UNKNOWN_OUTCOME 并保持冻结，不按“未交付”释放（REQ-008 优先）。
- 验收条件：异步任务轮询期间取消：不再发起新的调用，继续查询到外部终态后 Run CANCELLED，冻结全部释放；取消后无新 Attempt 记录。

### REQ-010 恢复与核对

- 业务规则：恢复器每 15 秒扫描：Worker 租约过期的 RUNNING NodeRun、10 标记 `EXPIRED_PENDING_RECONCILE` 的占用、长时间 SENT 无结果的 Invocation；恢复前先核对 Invocation 状态（有 externalTaskId → 转轮询；无 externalTaskId 且支持幂等 → 同键重放；否则 UNKNOWN_OUTCOME）；不重复已成功的节点与结算（PRD FR-09、AT-17）。
- 验收条件：在调用发出后强制终止 Worker：新 Worker 依据 Invocation 状态恢复或进入 UNKNOWN_OUTCOME；结算与产物不重复。

### REQ-011 事件持久化

- 业务规则：Run 内事件 `(run_id, seq)` 唯一且严格递增；事件类型按 PRD §11.3（job.queued、run.started、assignment.accepted、node.ready、node.started、invocation.accepted、invocation.waiting、invocation.retrying、invocation.uncertain、node.completed/failed/skipped、run.succeeded/failed/cancelled、credit.updated 等）；状态类事件与状态更新同事务写入，提交后发布 Redis 通知；payload 只含授权摘要，不含外部原始响应。
- 验收条件：并发写入 100 个事件序号 1–100 无空洞无重复；payload 不含凭据与原始响应。

### REQ-012 配额

- 业务规则：每用户活跃（QUEUED/RUNNING/WAITING_EXTERNAL）Job ≤ `USER_MAX_ACTIVE_JOBS`（默认 5），每日受理 ≤ `USER_MAX_DAILY_JOBS`（默认 100），超出 429。当前 Run 结果待核对（UNKNOWN_OUTCOME）的任务不计入活跃数：平台已不再执行它，冻结的积分仍占用可用余额；列表与详情对这类任务显示“结果待核对”。
- 验收条件：第 6 个活跃任务被拒绝。

### REQ-013 重新执行

- 业务规则：FAILED、CANCELLED 的 Job 可 `POST /api/v1/jobs/:id/retry`（幂等键）：重新报价（同一能力与输入，可能匹配到不同服务或新价格），用户确认后创建新 Run 与新冻结；原 Run、Invocation、产物保留。REVIEWING 的重做见 [16](../16-acceptance-reviews/requirements.md)。
- 验收条件：重试后 Job 下有 2 个 Run，第一个 Run 不变；REVIEWING 调用返回 409。

### REQ-014 查询与页面

- REQ-014.01 接口：`GET /api/v1/jobs?keyword&status&from&to&agentId&cursor`（仅本人）；`GET /api/v1/jobs/:id`（任务、分配记录、Run 列表、费用（报价/冻结/已结算）、错误摘要、产物概况）；`GET /api/v1/runs/:id`（节点、Invocation 与 Attempt 摘要、费用）。非 owner 404。
- REQ-014.02 页面：`/jobs`（我的任务列表与筛选）；`/jobs/new`（填写需求与输入（按 Agent inputSchema 动态表单）、选择指定或自动匹配、预算、附件 → 显示报价、候选与推荐原因、数据接收方与字段 → 勾选确认 → 提交，按钮防重复；报价过期提示重新报价）；`/jobs/:id` 基础详情（状态、分配、费用、取消、重新执行；实时部分见 14）。
- 验收条件：E2E（05 示例服务 mock 模式）：发布文案任务 → 报价 → 确认外发 → 提交 → 列表出现 → 详情最终“待验收”；关闭浏览器后重新打开状态一致（AT-12）。

## 待确认项

1. 公开任务大厅：PRD FR-07“公共任务大厅只展示发布者授权的脱敏信息，默认我的任务私有”；假设 P0 只提供“我的任务”，公开展示随 P1 手动邀请（22）一起评估。
2. Job DRAFT：假设 P0 以报价快照代替持久化草稿。
3. 取消后外部仍成功交付的结果：假设不向用户计费（服务方承担），结果作为记录保留；需按 PRD FR-14 责任规则评审。
4. 报价有效期 15 分钟、轮询次数 200、满载等待 5 分钟、配额默认值为假设值。
5. 平台故障导致的失败默认由平台承担（不计费），PRD 标注待评审。
