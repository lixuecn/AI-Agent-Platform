# 10 服务治理：健康探测、并发租约与服务指标 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 包结构：新增 `packages/service-governance`（limits、leases、health）（来源：PRD §7.4）。
- 队列：Redis + BullMQ，队列名在 `packages/contracts/src/queues.ts`，Worker 在 `apps/worker/src`（来源：现有代码）。
- 租约经验：04 网关的 claim/renew/心跳与所有权令牌、同步抛错保护（来源：04 实现与 [[pitfall-tools-gateway]] 记忆）。
- 出站：09 `SafeHttpClient`。
- 测试命令：`pnpm test`（Redis db 15、`agent_studio_test`）（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 健康探测（关联 REQ-001）
  - 实现方案：`AgentHealthCheck(id, agentVersionId, observedAt, status, latencyMs, reason)`；`Agent.healthStatus`、`healthUpdatedAt`；`QueueName.AGENT_HEALTH`；调度器用 BullMQ 重复任务按 Agent 带抖动入队；`evaluateHealth(history, callStats)` 纯函数实现阈值规则；真实调用终态通过 `reportInvocationOutcome` 更新滑动窗口（Redis）。07 的可执行判定读取 `healthStatus`。
  - 涉及文件：`packages/service-governance/src/health/*`、`apps/worker/src/queues/agent-health.ts`（新增）、`packages/contracts/src/queues.ts`、schema 与迁移（修改）。
  - 接口与数据变化：新增 `agent_health_checks` 表与 Agent 健康列。
  - 验证方式：`health-evaluate.spec.ts`、`agent-health.int-spec.ts`（桩服务）。
  - 完成证据：待开发
- [ ] DES-002 并发租约（关联 REQ-002）
  - 实现方案：`ServiceLease(id, invocationId UNIQUE, agentId, fencingToken BIGINT, status ACTIVE/RELEASED/EXPIRED_PENDING_RECONCILE, expiresAt, createdAt)`；Redis Lua 脚本原子执行“计数 < 上限则 ZADD invocationId(score=expiresAt) 并 INCR fence”；数据库同步写入占用；`renew/release` 校验 token；清理任务把 Redis 过期项转为数据库 `EXPIRED_PENDING_RECONCILE` 并通知 13 核对；占用计数以数据库 ACTIVE + PENDING 为准、Redis 为快速路径，启动时从数据库重建 Redis。
  - 涉及文件：`packages/service-governance/src/leases/*`（新增）、schema 与迁移。
  - 接口与数据变化：新增 `service_leases` 表。
  - 验证方式：`leases.int-spec.ts`（多 Worker 并发、旧 token 拒绝、异步占用保留、Redis 丢失后重建）。
  - 完成证据：待开发
- [ ] DES-003 指标聚合（关联 REQ-003）
  - 实现方案：`AgentMetric(agentId, windowStart, counts Json, p50Ms, p95Ms, queueWaitP95Ms)` 主键 (agentId, windowStart)；每 5 分钟聚合最近 2 小时的 Invocation（13 的 `agent_invocations`）并 upsert；百分位用 PostgreSQL `percentile_cont`；`getAgentQuality(agentId)` 供 12 评分使用（含样本数）。
  - 涉及文件：`packages/service-governance/src/metrics/*`、`apps/worker/src/jobs/metrics-rollup.ts`（新增）。
  - 接口与数据变化：新增 `agent_metrics` 表。
  - 验证方式：`metrics-rollup.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 开发者监控接口与页面（关联 REQ-004）
  - 实现方案：`GovernanceController`：`/developer/agents/:id/metrics`、`/developer/invocations`（DTO 白名单字段，不含 input/output/用户 ID）；页面用 ECharts 或 antd 统计组件展示健康历史与指标（图表库按 PRD §7.1，ECharts 引入需确认，P0 可先用表格与统计卡片）。
  - 涉及文件：`apps/api/src/governance/*`、`apps/web/src/pages/developer/{monitor,invocations}/*`（新增）。
  - 接口与数据变化：见 requirements.md。
  - 验证方式：`governance-api.int-spec.ts`、`e2e/developer-monitor.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 图表库：P0 用统计卡片与表格，ECharts 在 26（P1）引入。
2. 见 requirements.md 待确认项。
