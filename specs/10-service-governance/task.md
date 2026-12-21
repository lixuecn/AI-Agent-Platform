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
  - 待 13：“旧 token 写入 Invocation 被拒绝”的端到端验收。由 13 在写 Invocation 的事务内调用 `assertFence`，届时补测试。
- [ ] TASK-003 服务指标聚合（待 13）
  - 关联：REQ-003；DES-003
  - 前置依赖：[13 TASK-001](../13-job-dispatch/task.md)（agent_invocations 表）
  - 验证：`metrics-rollup.int-spec.ts`。
- [ ] TASK-004 开发者监控接口与页面（部分完成）
  - 关联：REQ-004；DES-004
  - 前置依赖：TASK-001、TASK-003
  - 验证：`governance-api.int-spec.ts`、`e2e/developer-monitor.spec.ts`。
  - [x] TASK-004.01 `GET /developer/agents/:id/metrics`（健康历史与当前并发）与监控页 `/developer/agents/:id/monitor`
    - 改动：新增 `apps/api/src/governance/*`、`apps/web/src/pages/developer/agents/AgentMonitor.tsx`、`apps/web/e2e/developer-monitor.spec.ts`、`apps/api/test/governance-api.int-spec.ts`；修改 `apps/api/src/app.module.ts`、`apps/web/src/{navigation,router}.tsx`、`apps/web/src/features/registry/api.ts`、`AgentSettings.tsx`。
    - 结果：接口测试 4 项通过，覆盖所有者可见、他人 404、参数 400、24 小时历史不截断与超限标记。E2E 1 项通过。
  - [ ] TASK-004.02 `/developer/invocations` 接口与页面、监控页指标部分（待 13 与 TASK-003）

## 测试记录（2026-12-20）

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
