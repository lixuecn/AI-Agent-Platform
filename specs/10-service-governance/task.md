# 10 服务治理：健康探测、并发租约与服务指标 — 任务

前置目录：[07](../07-agent-registry/task.md)、[09](../09-agent-gateway/task.md)。

本目录分两个阶段交付：

- 阶段 1：TASK-001、TASK-002、TASK-004（部分）。
- 阶段 2：依赖 [13 TASK-001](../13-job-dispatch/task.md) 的 `agent_invocations` 表，包括 TASK-003、TASK-004 的调用记录与指标部分、TASK-002 的“旧 token 写入 Invocation 被拒绝”验收。

- [x] TASK-001 `packages/service-governance` 骨架与健康探测
  - 关联：REQ-001；DES-001
  - 前置依赖：[07 TASK-004](../07-agent-registry/task.md)；[09 TASK-001](../09-agent-gateway/task.md)
  - 验证：`health-evaluate.spec.ts`、`agent-health.int-spec.ts`（governance 与 worker 各一个）。
  - 改动：
    - 新增：`packages/service-governance/`（health、fixtures 与测试）、`packages/contracts/src/governance.ts`、`apps/worker/src/queues/agent-health.ts`；
    - 修改：`packages/contracts/src/{queues,registry,index}.ts`、`apps/worker/src/{main,config}.ts`、`packages/database/src/{client.ts,repositories/registry.ts}`、`apps/api/src/registry/registry.service.ts`、`apps/web/src/features/registry/labels.tsx`；
    - schema 与迁移 `20261221023647_service_governance`、`20261221030349_utc_session_timezone_fixup`、`20261221040000_utc_fixup_expiries`；新增 `apps/worker/test/{agent-health-retry.int-spec,health-fixtures}.ts`。
  - 结果：governance 包健康相关测试 13 项通过（evaluate 6 + 健康集成 7），worker 健康集成 1 项 + 失败重投 2 项通过，UTC 校正迁移 2 项通过。AT-19 的离线判定与恢复、版本切换、周期认领幂等、失败任务重投均已覆盖。
- [x] TASK-002 并发租约与 fencing
  - 关联：REQ-002；DES-002
  - 前置依赖：[07 TASK-001](../07-agent-registry/task.md)（可与 TASK-001 并行）
  - 验证：`leases.int-spec.ts`。
  - 改动：新增 `packages/service-governance/src/leases/leases.ts`、`service_leases` 表与 `service_lease_fence_seq` 序列。
  - 结果：9 项通过。AT-18（3 个 Worker、上限 2，恰好 2 个成功）、fencing、异步占用保留与待核对、过期后不能续期或释放（含长事务跨过期时间）、大小写不同的 UUID 不越限均已覆盖。
  - 阶段 2 补验收：“旧 token 写入 Invocation 被拒绝”由 13 覆盖：`apps/worker/test/execution.int-spec.ts`「租约过期后旧持有者写入被拒绝；恢复器按同一幂等键重放，结果不重复」与 `execution-cr.int-spec.ts` 的旧 token 对齐用例通过（2026-12-21）。
- [x] TASK-003 服务指标聚合
  - 关联：REQ-003；DES-003
  - 前置依赖：[13 TASK-001](../13-job-dispatch/task.md)（agent_invocations 表）
  - 验证：`apps/worker/test/metrics.int-spec.ts`（6 项）；接入 12 的验收见 `apps/api/test/developer-invocations.int-spec.ts` 第 4 项。
  - 改动：
    - 新增：`packages/service-governance/src/metrics/metrics.ts`（`rollupMetrics`、`pruneMetrics`、`metricsSummary`、`metricsHourly`、`agentSuccessRates`、`agentQuality`）、`apps/worker/src/queues/agent-metrics.ts`、迁移 `20261222100000_agent_metrics`（`agent_metrics` 表、`agent_invocations(agent_id, created_at)` 索引）与 `20261222110000_agent_metrics_rollup_state`（回算水位表、`agent_invocations(updated_at)`、`agent_metrics(window_start)` 索引）；
    - 修改：`packages/contracts/src/{governance,queues}.ts`、`packages/database/prisma/schema.prisma`、`apps/worker/src/main.ts`、12 的 `apps/api/src/scheduler/matching/matching.service.ts`、`apps/api/src/marketplace/{market-view,marketplace.service}.ts`。
  - 结果：6 项通过。覆盖 AT-17（4 成功、1 失败、1 取消 → 4/5；结果不明单列、未外发不计、进行中单列）、P50/P95/排队 P95、首次补算与重复回算、数小时后核对的调用与停机期间的调用补算（G2-01）、执行中取消后外部成功/失败按用户取消统计（G2-02）、两个连接并发回算（G2-05）、小时指标严格限定范围与首尾实时段（G2-03）、小时样本不足标记（G2-07）、30 天窗口精确边界（G2-04）、90 天保留。市场卡片与详情、匹配评分接入（接口测试 1 项，含样本不足时保留样本数与推荐原因 G2-10）。
- [x] TASK-004 开发者监控接口与页面
  - 关联：REQ-004；DES-004
  - 前置依赖：TASK-001、TASK-003
  - 验证：`governance-api.int-spec.ts`、`developer-invocations.int-spec.ts`、`e2e/developer-monitor.spec.ts`。
  - [x] TASK-004.01 `GET /developer/agents/:id/metrics`（健康历史与当前并发）与监控页 `/developer/agents/:id/monitor`
    - 改动：新增 `apps/api/src/governance/*`、`apps/web/src/pages/developer/agents/AgentMonitor.tsx`、`apps/web/e2e/developer-monitor.spec.ts`、`apps/api/test/governance-api.int-spec.ts`；修改 `apps/api/src/app.module.ts`、`apps/web/src/{navigation,router}.tsx`、`apps/web/src/features/registry/api.ts`、`AgentSettings.tsx`。
    - 结果：接口测试 4 项通过，覆盖所有者可见、他人 404、参数 400、24 小时历史不截断与超限标记。E2E 1 项通过。
  - [x] TASK-004.02 `/developer/invocations` 接口与页面、监控页指标部分
    - 改动：新增 `apps/api/src/governance/{invocations-query.service,invocations.controller}.ts`、`apps/web/src/pages/developer/Invocations.tsx`、`apps/api/test/developer-invocations.int-spec.ts`；修改 `governance.service.ts`（`metrics`、`hourly`）、`governance.module.ts`、`AgentMonitor.tsx`（指标卡片与小时表格）、`features/registry/api.ts`（`useDeveloperInvocations`）、`apps/web/src/{navigation.ts,router.tsx}`（“调用记录”上线）、`e2e/{developer-monitor,developer}.spec.ts`、`governance-api.int-spec.ts`。
    - 结果：接口测试 4 项 + 监控接口更新 1 项通过：只返回白名单字段（不含输入、输出、错误详情、用户身份）、分页与筛选、重试成功的调用不显示旧错误码（G2-08）、他人列表为空（带他人 agentId 也为空）、普通用户 403、参数 400；监控接口返回实时指标与限定在查询范围内的小时窗口。E2E：监控页显示成功率 50.0% 与“样本不足”、进入调用记录、按状态筛选、他人看不到。

## 测试记录（阶段 2，2026-12-21）

- `pnpm typecheck`、`pnpm lint`：通过。
- `pnpm test`：全部通过（CR 第 1 轮修复后重跑）。
  - contracts 71、database 129、tools 136、web 44、agent-gateway 95；
  - service-governance 22、worker 53、api 264；
  - agent-runtime 13 通过、8 跳过。
- `pnpm test:e2e`：41 项通过（含更新后的 `developer-monitor.spec.ts`）。
- `pnpm test:provider`：46 项通过。

## 测试记录（阶段 1，2026-12-20）

- `pnpm typecheck`：16/16 通过；`pnpm lint`：通过。
- `pnpm test`：全部通过（第 2 轮修复后重跑）。
  - contracts 50、database 90、tools 136、web 36、agent-gateway 95；
  - service-governance 22、worker 7、api 209；
  - agent-runtime 11 通过、8 跳过。
- `pnpm test:e2e`：36 项通过。
- `pnpm test:provider`：46 项通过。

## CR 记录

- 第 1 轮（Codex）提出 9 项，全部确认并修复：
  1. 锁键改为规范化 UUID 文本；
  2. 过期后不能续期；
  3. 普通释放不能清除待核对占用，新增 `releaseReconciledLease`；
  4. UTC 切换后的存量数据迁移；
  5. OFFLINE 恢复需连续 2 次成功；
  6. 旧版本迟到的探测不覆盖新版本状态；
  7. 调用错误窗口按版本区分；
  8. 认领与入队幂等（条件认领 + 稳定 jobId）；
  9. 按到期时间调度的延时任务，tick 只补漏。

  每项都补了回归测试。
- 第 2 轮（Codex，最后一轮）：确认第 1 轮第 1、5、6、7 项已修复；第 2、3、4、8、9 项仍有边界缺陷，另提 1 项新问题，共 5 项，全部确认并修复：
  1. 已过期会话可能重新有效 → 新增迁移 `20261221040000_utc_fixup_expiries`，按每行时区偏移校正会话有效期；
  2. 长事务跨过期时间仍能续期、释放、通过 fencing → 改用 `clock_timestamp()`；
  3. 失败的 probe 任务保留后同一 jobId 无法重新投递 → 退避重试 3 次，最终失败后移除；
  4. UTC 切换遗漏域名验证有效期 → 同一迁移校正 `host_verifications.expires_at/valid_until`；
  5. 监控页标示 24 小时但只返回 200 条 → 上限改为 1600 条（覆盖 24 小时），超出时返回 `checksTruncated` 并在页面提示。

  每项都补了回归测试（租约 1、worker 2、迁移 2、接口 1），全量门禁重新通过。

### 阶段 2 CR

- 第 1 轮（Codex）提出 11 项：阻塞 1、重要 7、建议 3。修复 10 项，1 项不修复：
  1. G2-01（阻塞）固定回看 3 小时会漏掉迟到的终态和停机期间的调用 → 改为水位制回算（`metrics_rollup_state`），按 `updated_at` 找出有变化的窗口并整窗重算，首次运行从保留期起点补算；
  2. G2-02 执行中被用户取消、随后外部返回结果的调用进了分母 → 用户请求取消之后才结束的调用计为用户取消；
  3. G2-03 小时指标超出查询范围 → 完整小时读表，首尾不足一小时实时计算并标记 `partial`；
  4. G2-04 30 天成功率与 P50 窗口不一致 → 统一为精确的 [now − 30 天, now]；
  5. G2-05 多 Worker 重叠回算可能用旧结果覆盖新结果 → 全局 advisory lock；
  6. G2-06 匹配重复计算用不到的 P50 → 拆出 `agentSuccessRates`，市场只对展示项、可信服务查 P50；
  7. G2-07 小时成功率没有样本不足标记 → 改为 `SampledValue`；
  8. G2-08 重试成功后仍显示上一次的错误码 → 接口只对等待重试、失败、结果不明、取消返回错误码；
  9. G2-09 回算与清理缺索引 → 新增 `agent_invocations(updated_at)`、`agent_metrics(window_start)`；
  10. G2-10 市场样本不足时样本数归零、推荐原因不准 → 保留真实样本数，推荐原因区分成功率与评分；
  11. G2-11（不修复）推荐排序未使用成功率：12 要求按“质量与样本”排序，质量由成功率与评分各半组成，评分 16 才有；在 16 接入评分时一并改为按质量排序（design 差异 13）。2026-12-22 已由 16 完成。

  每项修复都补了回归测试（worker 指标 3 → 6 项，接口测试增加断言），全量门禁重新通过。
- 第 2 轮（Codex，最后一轮）：第 1 轮 11 项中 8 项判定已修复，G2-11 按记录延期到 16；G2-04、G2-07 部分修复，留有 2 处小问题，没有新的阻塞或重要问题。2 处小问题均已修复：
  1. G2-04 遗留：截止时刻所在小时整窗读表，会计入晚于 now 的调用 → 完整小时只取 [ceilHour(since), hourOf(now))，截止小时实时计算到 now，补了边界断言；
  2. G2-07 遗留：没有有效样本的小时行不显示“样本不足” → 统一按 `!trusted` 显示。

  修复后重跑 typecheck、lint、`pnpm test`（worker 53、api 264 等全部通过）、E2E 41 项，全部通过。Codex 结论为有条件通过，条件即上述 2 处小问题，现已修复，阶段 2 完成（2026-12-21）。
