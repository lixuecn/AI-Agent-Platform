# 10 服务治理：健康探测、并发租约与服务指标 — 设计

## 技术背景

- Monorepo：pnpm 10 + Turborepo，包名 `@agent-studio/*`，Node ≥ 22、TypeScript 6（来源：`AGENTS.md`「技术栈」）。
- 后端 NestJS 12（ESM，导入带 `.js`）、Prisma 7 + `@prisma/adapter-pg` + PostgreSQL 16、ioredis 6 + BullMQ 6；前端 React 19 + antd 6 + TanStack Query 5；跨端契约用 Zod 4，放在 `packages/contracts`（来源：`AGENTS.md`「技术栈」「目录结构」）。
- 新增 `packages/service-governance`（health、leases）。按 PRD §7.4，包通过 `dist` 被 api、worker 引用，改动后需先运行 `pnpm turbo build --filter='./packages/*'`（来源：`AGENTS.md`「目录结构」、[07 design](../07-agent-registry/design.md)）。
- 队列：队列名与任务数据在 `packages/contracts/src/queues.ts`，消费进程在 `apps/worker/src`（来源：`AGENTS.md`「目录结构」、现有代码）。
- 可复用模块：
  - 09 的 `SafeHttpClient`（受控出站、超时、响应大小上限、SSRF 防护）（来源：`packages/agent-gateway/src`，[09 design](../09-agent-gateway/design.md)）；
  - 07 的 `resolveExecutableVersion`（可执行判定读取健康状态）（来源：`packages/database/src/repositories/registry.ts`）；
  - 04 的租约与所有权令牌经验（来源：`packages/tools`，04 实现）。
- 本机没有 Docker；PostgreSQL 用 Postgres.app，Redis 从源码编译（来源：`AGENTS.md`「本机环境」）。
- 测试命令：`pnpm typecheck && pnpm lint`、`pnpm test`（串行，Redis db 15、`agent_studio_test`）、`pnpm test:e2e`、`pnpm test:provider`（来源：`AGENTS.md`「常用命令」、根 `package.json`）。

## 分阶段交付

`agent_invocations` 表由 [13 TASK-001](../13-job-dispatch/task.md) 建立。以下三项依赖它，在 13 完成后作为阶段 2 交付（2026-12-21 完成）：

- DES-003 指标聚合；
- DES-004 中的 `/developer/invocations` 接口与页面，以及监控页的指标部分；
- DES-002 验收“旧 token 写入 Invocation 被拒绝”。本阶段已提供 `assertFence(db, invocationId, token)`，13 在写 Invocation 的事务内调用。

## 与原设计的差异

1. **租约以数据库为准，不使用 Redis Lua**：原设计是 Redis 计数为快速路径、数据库同步写入。两处存储会出现不一致，且 Redis 丢失后需要重建。现在全部在一个 PostgreSQL 事务内完成：
   - 用 `pg_advisory_xact_lock(hashtextextended('gov-lease:' || agentId::uuid::text, 0))` 按 Agent 串行化；
   - 统计 ACTIVE + EXPIRED_PENDING_RECONCILE 占用后插入；
   - fencing token 取自全局序列 `service_lease_fence_seq`；
   - 截止时间用数据库 `now()` 计算。

   多 Worker 下不会越限，也不需要“Redis 丢失后重建”的测试。
2. **健康状态单独建表**：没有在 Agent 上加列，新建 `agent_health_states` 表，字段包括 agentId 主键、status、agentVersionId、reason、changedAt、nextProbeAt。原因：
   - 探测写入不会改动 Agent 行，避免与 07 的版本封存触发器、条件更新冲突；
   - 记录判定所属的版本，版本不一致时 `healthStateOf` 返回 UNKNOWN，新版本从 UNKNOWN 重新开始。
3. **状态命名**：07 使用的 ONLINE 统一改为 PRD §4.4 的 HEALTHY，涉及 contracts、database、api、web。
4. **调度方式**：没有用 BullMQ 重复任务，改为按到期时间调度。
   - 每个 Agent 的下一次探测是一个延时任务，jobId 为 `probe-<agentId>-<dueEpoch>`。
   - 执行时先用条件更新 `claimProbe` 认领周期（`WHERE next_probe_at = due`），再把下一次探测推迟到 `now + 60s ± 10%`。
   - 每 15 秒的 tick 只做三件事：补入漏掉的到期 Agent、清理 7 天前的探测记录、执行 `expireStaleLeases`。

   这样实际间隔不受扫描粒度影响，重复或重放的任务也认领不到同一周期。

   probe 任务失败时退避重试 3 次，最终失败后移除（`removeOnFail: true`），tick 才能用同一 jobId 重新投递；保留的失败任务会让 BullMQ 把重新投递当作重复忽略（CR2）。
5. **OFFLINE 恢复门槛**：OFFLINE 只有在连续 2 次探测成功后才离开，之后再按错误率判定 HEALTHY 或 DEGRADED。间歇成功或调用错误率都不能让 Agent 提前回到可执行范围。
6. **待核对释放分开**：
   - `releaseLease` 只接受未过期的 ACTIVE 租约；
   - 待核对占用由 13 核对出终态后调用 `releaseReconciledLease` 释放；
   - `renewLease` 要求租约未过期，且新截止时间在未来；
   - 过期判断用 `clock_timestamp()`（语句执行时的实际时间），而不是 `now()`（事务开始时间），调用方在长事务中等到过期后再操作同样被拒绝（CR2）。
7. **会话时区固定为 UTC（全项目）**：在本机数据库时区（America/Los_Angeles）下，adapter-pg 写入的时间戳与 SQL `now()` 相差 8 小时，导致租约过期判定和调度错误。修复如下：
   - `createPrismaClient` 设置 `options: '-c TimeZone=UTC'`；
   - 数据迁移 `20261221030349_utc_session_timezone_fixup` 作废切换前未使用的密码重置令牌，并把现存会话的有效期限制在 7 天内；
   - 数据迁移 `20261221040000_utc_fixup_expiries`（CR2）校正会话与域名验证（`host_verifications.expires_at/valid_until`）的有效期：按每行时间点减去“UTC 墙上时间 − 数据库默认时区墙上时间”，只缩短不延长，UTC 库上不改变数据。已过期的会话和验证因此不会重新有效。
8. **监控页入口**：页面为 `/developer/agents/:id/monitor`，“Agent 设置”页增加“服务监控”链接。P0 使用统计卡片与表格，不引入 ECharts。探测历史上限 1600 条，覆盖默认 24 小时的全部探测（86400 ÷ 最短间隔 54 秒）；超过上限时返回 `checksTruncated` 并在页面提示（CR2）。

9. **指标表结构与回算方式（阶段 2）**：计数用独立整型列代替 `counts Json`，便于 30 天求和与约束。原设计“每 5 分钟聚合最近 2 小时”会永久漏掉数小时后才核对出结果的调用和回算停机期间的调用（CR G2-01），改为按 `updated_at` 水位找出有变化的窗口整窗重算，并用全局 advisory lock 避免多 Worker 相互覆盖（G2-05）。
10. **P50 的计算**：中位数无法由小时值合并，`agentQuality` 的 P50 按原始成功调用实时计算（使用新索引 `agent_invocations(agent_id, created_at)`）；成功率取回算表，最多滞后一个回算周期。耗时只统计成功调用（失败调用的耗时多为超时，会拉高分位数）。
11. **质量统计不区分版本**：`agentQuality` 按服务汇总近 30 天，新版本发布后沿用旧版本的成功率。PRD 未要求按版本区分；需要时可在 `agent_metrics` 加版本列。
12. **调用记录的可见范围**：未外发的调用（`attempt_count = 0`）对服务方不可见；他人的 agentId 返回空列表而不是 404，与“只列本人数据”的列表语义一致，同样不泄露是否存在。
13. **12 的 `recommended` 排序暂不接入**：12 REQ-001.01 的推荐排序“按质量与样本”，质量由成功率与评分各半组成，评分在 16 才有数据。阶段 2 只接入卡片与详情的成功率、P50 和匹配评分；推荐排序在 16 接入评分时一并改为按质量排序，目前仍按发布时间倒序（12 design“分阶段交付”）。2026-12-22 已由 16 完成：推荐排序按 `qualityScore`（成功率与评分）与样本数，见 [16 DES-004](../16-acceptance-reviews/design.md)。

## 设计项

- [x] DES-001 健康探测（关联 REQ-001）
  - 实现方案：
    - `evaluateHealth(checks, calls, current)` 是纯函数，按以下顺序判定：
      1. 连续 3 次失败 → OFFLINE；
      2. 当前为 OFFLINE 且连续成功不足 2 次 → 保持 OFFLINE；
      3. 最近 10 次中失败 ≥ 3（只计最近一次连续 3 次失败之后的记录），或真实调用错误率 > 30%（样本 ≥ 5）→ DEGRADED；
      4. 连续 2 次成功 → HEALTHY；
      5. 其他情况保持原状态。
    - `probeOnce` 经 `SafeHttpClient` 发出 GET 请求，超时 5 秒、响应上限 16KB，期望 200 且 `{status:"ok"}`。
    - `evaluateAndStore` 以 `FOR SHARE` 锁定 Agent 行，校验当前版本和 PUBLISHED/PAUSED 状态。过时的结果只写入历史，不更新状态。
    - `reportInvocationOutcome` 把真实调用结果写入 Redis 窗口 `gov:calls:<agentId>:<versionId>`。输入被拒、未同意授权、冲突、取消等不计入。
    - Worker 使用 `agent-health` 队列，tick 与 probe 两类任务。
  - 涉及文件：
    - 新增：`packages/service-governance/src/health/{evaluate,probe}.ts`、`packages/contracts/src/governance.ts`、`apps/worker/src/queues/agent-health.ts`；
    - 修改：`packages/contracts/src/queues.ts`、`apps/worker/src/{main,config}.ts`、`packages/database/src/repositories/registry.ts`（`healthStateOf`）、`apps/api/src/registry/registry.service.ts`、`apps/web/src/features/registry/labels.tsx`；
    - schema 与迁移 `20261221023647_service_governance`。
  - 接口与数据变化：
    - 新增 `agent_health_states`、`agent_health_checks` 表与 `AgentHealth` 枚举；
    - Agent 摘要的 `health` 改为 UNKNOWN/HEALTHY/DEGRADED/OFFLINE。
  - 验证方式：
    - `packages/service-governance/test/health-evaluate.spec.ts`（6）；
    - `packages/service-governance/test/agent-health.int-spec.ts`（7，桩服务）；
    - `apps/worker/test/agent-health.int-spec.ts`（1，启动 dist/main.js 完成探测，并断言下一次探测的延时任务）；
    - `apps/worker/test/agent-health-retry.int-spec.ts`（2，数据库短暂故障后重试成功；重试用尽后任务被移除，同一 jobId 可重新投递）；
    - `packages/database/test/migrate.int-spec.ts` 中 UTC 有效期校正迁移 2 项。
  - 完成证据：上述测试全部通过，覆盖以下场景：
    - AT-19：连续 3 次失败 → OFFLINE，且不可执行；恢复 2 次成功 → HEALTHY；单次失败不改变 HEALTHY；
    - 格式错误、出站被拒都记为失败；
    - 调用错误率触发 DEGRADED；
    - 新版本从 UNKNOWN 重新开始，旧版本迟到的结果不覆盖新状态；
    - 周期认领幂等，失败任务可重新投递；
    - 探测记录保留 7 天；
    - 旧时区写入的会话与域名验证有效期被校正，UTC 与东八区不延长。

    `pnpm test` 全部通过（2026-12-20）。
- [x] DES-002 并发租约（关联 REQ-002）
  - 实现方案：
    - 数据库权威事务，见差异 1。
    - `acquireLease` 的上限为 min(版本 `limits.maxConcurrency`, `PLATFORM_AGENT_MAX_CONCURRENCY`=20)。
    - 错误码：SATURATED、LEASE_HELD、STALE_LEASE、NO_VERSION。
    - `renewLease`、`releaseLease`、`releaseReconciledLease`、`assertFence` 都校验 token，并以数据库时间判断是否过期。
    - `expireStaleLeases` 把过期的 ACTIVE 租约转为 EXPIRED_PENDING_RECONCILE，这类租约继续占用名额。
    - `leaseOccupancy` 供监控页使用。
  - 涉及文件：`packages/service-governance/src/leases/leases.ts`（新增）、schema 与迁移（含 `service_lease_fence_seq`）。
  - 接口与数据变化：新增 `service_leases` 表（invocationId 唯一）与 `ServiceLeaseStatus` 枚举。
  - 验证方式：`packages/service-governance/test/leases.int-spec.ts`（9）。
  - 完成证据：9 项测试通过，覆盖以下场景：
    - AT-18：3 个独立连接同时为 maxConcurrency=2 的 Agent 获取租约，恰好 2 个成功，其余返回满载；
    - 上限取最小值，token 单调递增；
    - 只有持有者能续期或释放，旧 token 被拒绝；
    - 异步受理后保留占用，过期转为待核对且继续占用，核对后释放；
    - 过期后、清理前不能续期或释放；事务在过期前开始、等到过期后再操作同样被拒绝；
    - 大小写不同的同一 Agent ID 并发获取时不越限。

    “旧 token 写入 Invocation 被拒绝”由 13 的 `apps/worker/test/execution.int-spec.ts`「租约过期后旧持有者写入被拒绝」覆盖并通过（阶段 2，2026-12-21）。
- [x] DES-003 指标聚合（关联 REQ-003）
  - 实现方案：
    - `AgentMetric(agentId, windowStart, total, succeeded, failed, timedOut, unknown, cancelled, p50Ms, p95Ms, queueWaitP95Ms)`，主键 (agentId, windowStart)，计数用独立列（见差异 9）；
    - 口径：只统计已外发的调用（`attempt_count > 0`），窗口按调用创建（派发）时间的 UTC 小时；超时 = FAILED 且 `AGENT_TIMEOUT`；成功率 = 成功 ÷（成功 + 失败 + 超时），用户取消与结果不明不进分母；样本 < 5 标记不可信；
    - 用户取消：调用被取消，或用户请求取消（`runs.cancel_requested_at`）之后才结束的调用；外部真实结果仍保留在调用上供审计（CR G2-02）；
    - `rollupMetrics`：Worker 队列 `agent-metrics` 每 5 分钟执行一次。在全局 advisory lock 事务内，找出水位（回退 10 分钟覆盖未提交写入）之后 `updated_at` 有变化的已外发调用所在的小时窗口，整窗重算并 upsert，再把水位推进到本次开始时刻。首次运行从 90 天保留期起点补算，停机恢复后自动补算（CR G2-01、G2-05）。百分位用 `percentile_cont`；`pruneMetrics` 删除 90 天前的窗口；
    - `metricsSummary`（监控页，按原始调用实时计算，含进行中）；`metricsHourly` 严格限定在查询范围内，完整小时读回算表，首尾不足一小时的部分实时计算并标记 `partial`（CR G2-03）；小时成功率带样本数与可信标记（G2-07）；
    - 供 12 使用：`agentSuccessRates`（匹配评分，窗口精确为 [now − 30 天, now]，首个不完整小时与截止小时实时计算，其余完整小时读回算表）；`agentQuality`（市场卡片与详情，另对可信服务实时计算成功调用的 P50，只查最终展示的服务）（CR G2-04、G2-06）。
  - 涉及文件：`packages/service-governance/src/metrics/metrics.ts`、`apps/worker/src/queues/agent-metrics.ts`（新增）；`apps/worker/src/main.ts`、`packages/contracts/src/{governance,queues}.ts`、12 的 `matching.service.ts`、`market-view.ts`、`marketplace.service.ts`（修改）。
  - 接口与数据变化：新增 `agent_metrics` 表与 `agent_invocations(agent_id, created_at)` 索引（迁移 `20261222100000_agent_metrics`）；新增 `metrics_rollup_state` 表与 `agent_invocations(updated_at)`、`agent_metrics(window_start)` 索引（迁移 `20261222110000_agent_metrics_rollup_state`）；新增队列 `agent-metrics`；12 的市场卡片/详情 `successRate`（样本不足时保留样本数）、`p50Ms` 与匹配评分的成功率开始有值。
  - 验证方式：`apps/worker/test/metrics.int-spec.ts`（6）、`apps/api/test/developer-invocations.int-spec.ts`（接入 12 的 1 项）。
  - 完成证据：全部通过（2026-12-21）：
    - AT-17：4 成功、1 失败、1 取消 → 成功率 4/5（样本 5，可信）；结果不明单列不进分母；未外发不计；进行中单列；P50 2500、P95 3850、排队 P95 365；
    - 首次回算补算全部窗口，重复回算结果相同；6 小时后才核对出结果的调用、回算停机期间写入的调用都会补算；超时计入分母；
    - 执行中取消后外部返回成功或失败，都按用户取消统计；结束之后才请求取消的按真实结果统计；
    - 两个连接同时回算互斥执行，结果正确；
    - 小时指标只覆盖查询范围，首尾段实时计算，各段合计等于汇总；同一小时的查询只返回一段；小时成功率带样本不足标记；
    - 30 天窗口起点落在小时中间时，起点之前同一小时的调用不计入、之后的计入；超过 90 天的窗口被清理；
    - 样本 4 时市场卡片不展示成功率、保留样本数 4，样本 5 时卡片与详情展示 80% 与 P50，匹配质量分 = (0.8 + 先验) / 2，推荐原因说明只有评分用了中性分。
- [x] DES-004 开发者监控接口与页面（关联 REQ-004）
  - 实现方案：
    - `GovernanceController` 提供 `GET /developer/agents/:id/metrics?from&to`，只对 Agent 所有者开放，其他人返回 404。返回当前健康状态与原因、探测历史（默认最近 24 小时，最多 1600 条，超出时 `checksTruncated` 为 true）、当前并发占用与上限。
    - 页面 `AgentMonitor` 用统计卡片与表格展示，每 30 秒刷新。
    - 监控接口增加 `metrics`（所选时间范围的实时汇总）与 `hourly`（回算的小时窗口）；页面增加指标卡片与小时表格，并链接到该服务的调用记录。
    - `GET /developer/invocations?agentId&status&from&to&cursor&limit`：按 Agent 开发者归属过滤，只列已外发的调用；DTO 白名单字段（id、agentId、服务名、版本、状态、尝试次数、时间、耗时、错误码），不含输入、输出、错误详情与用户身份；错误码只对等待重试、失败、结果不明、取消返回（重试成功的调用上保留的是此前尝试的错误，CR G2-08）；他人的 agentId 返回空列表（不区分是否存在）；游标分页按 (createdAt, id) 倒序。页面 `/developer/invocations` 支持按服务与状态筛选，筛选条件保存在 URL。
  - 涉及文件：
    - 新增：`apps/api/src/governance/{governance.service,governance.controller,governance.module,invocations-query.service,invocations.controller}.ts`、`apps/web/src/pages/developer/agents/AgentMonitor.tsx`、`apps/web/src/pages/developer/Invocations.tsx`；
    - 修改：`apps/api/src/app.module.ts`、`apps/web/src/features/registry/api.ts`（`useAgentMonitor`）、`apps/web/src/{navigation,router}.tsx`、`apps/web/src/pages/developer/agents/AgentSettings.tsx`。
  - 接口与数据变化：`AgentMonitorView`（增加 `metrics`、`hourly`）、`agentMonitorQuerySchema`、`DeveloperInvocationView`、`developerInvocationQuerySchema`（`packages/contracts/src/governance.ts`）。
  - 验证方式：`apps/api/test/governance-api.int-spec.ts`（4）、`apps/api/test/developer-invocations.int-spec.ts`（4）、`apps/web/e2e/developer-monitor.spec.ts`（1）。
  - 完成证据：已通过的部分如下：
    - 接口测试 4 项通过：
      - 所有者可见健康状态、带版本号的探测历史与当前并发，列表与详情显示真实健康状态；
      - 未发布的服务返回 UNKNOWN、无历史、并发上限为空；
      - 他人的服务返回 404（审核员同样看不到），普通用户返回 403，时间参数不合法返回 400；
      - 24 小时内每分钟一次的探测全部返回、最早的故障不被截断，超过上限才截断并标记；
    - E2E 通过：从服务配置页进入监控页，看到离线状态与原因、探测历史和当前并发；他人不可查看；
    - `pnpm test:e2e` 36 项全部通过（2026-12-20）。

    阶段 2（2026-12-21）：
    - 调用记录接口 3 项通过：只返回白名单字段、分页与筛选；他人列表为空、普通用户 403、参数 400；监控接口返回实时指标、小时窗口为空直到回算；
    - 未发布服务的监控响应包含全零指标；
    - E2E 通过：监控页显示成功率 50.0%、样本不足与 P50，点击“查看调用记录”进入筛选后的列表，按状态筛选，他人看到空列表；`pnpm test:e2e` 41 项全部通过。

## 待确认项

1. 图表库：P0 用统计卡片与表格，ECharts 在 26（P1）引入。
2. 平台单 Agent 并发上限 20、探测并发 3（`AGENT_HEALTH_CONCURRENCY`）为假设值，27 可调整。
3. UTC 数据迁移会让切换前的未用密码重置链接失效，用户需重新申请；会话最长保留 7 天。校正迁移假设旧数据都由未固定时区的旧客户端写入：若在新代码上线后才执行迁移，期间新写入的有效期也会被缩短（只影响非 UTC 数据库，结果是更早过期，偏安全）。
4. 见 requirements.md 待确认项。
