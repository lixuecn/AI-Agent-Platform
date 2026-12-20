# 10 服务治理：健康探测、并发租约与服务指标 — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) §4.4（Health 状态）、FR-09（agent-health 队列、租约与 fencing、异步保留逻辑并发）、FR-10（健康探测、服务指标、负载分层；熔断与故障切换为 P1）、§6（/developer/agents/:id/monitor、/developer/invocations）、§7.3（Redis 并发租约续期/Fencing、数据库保存外部占用）、§10（agent_health_checks、agent_metrics、service_leases）、§11.1（/developer/agents/:id/metrics、/developer/invocations）、AT-18、AT-19。

## 目标

持续判断外部 Agent 的健康状态并影响匹配；以全局一致的租约限制每个 Agent 的并发（多 Worker 下不越限，异步任务保留逻辑占用）；聚合服务指标供市场、开发者与管理端使用。

## 用户

调度（13/15/11）、开发者（服务监控、调用记录）、运维/管理员（18）。

## 范围

- 健康探测：发布前与定期探测、阈值判定、状态 UNKNOWN/HEALTHY/DEGRADED/OFFLINE、真实调用结果反馈。
- 并发租约：Agent 级逻辑并发上限、获取/续期/释放、fencing token、异步任务占用保留、过期清理与核对。
- 服务指标：成功率、端到端耗时 P50/P95、外部错误率、超时、未知结果率、队列等待、当前并发；按小时窗口聚合。
- 开发者服务监控页与调用记录列表（授权、脱敏摘要）。

## 非目标

- 熔断与故障切换（P1，见 [21](../21-circuit-breaker-failover/requirements.md)）。
- 用户/租户级配额与平台总限流（由 [13](../13-job-dispatch/requirements.md) 实现提交侧配额）。
- 管理端治理配置界面（P1，见 [26](../26-analytics-admin-ops/requirements.md)）。

## 需求

### REQ-001 健康探测

- 业务规则：`agent-health` 队列对每个 PUBLISHED/PAUSED 的当前版本按 60 秒 ± 10% 抖动探测 healthUrl（经 09 SafeHttpClient，超时 5 秒，期望 200 且 `{status:"ok"}`）；记录每次探测（时间、状态、耗时、原因）。判定：连续 3 次失败 → OFFLINE；最近 10 次中失败 ≥ 3 或真实调用错误率超阈值 → DEGRADED；连续 2 次成功且无近期错误峰值 → HEALTHY；新发布为 UNKNOWN。OFFLINE 的 Agent 不参与新匹配（12），恢复后经上述规则自动重新可用（PRD FR-10）。健康 200 不等于具备生成能力，真实调用结果同样计入。
- 验收条件：集成测试（桩服务）：连续 3 次失败后 OFFLINE 且可执行判定返回 OFFLINE；恢复 2 次成功后 HEALTHY；单次失败不改变 HEALTHY（AT-19）。

### REQ-002 并发租约

- 业务规则：`acquire(agentId, invocationId, ttl)` 原子检查“当前占用数 < min(版本 maxConcurrency, 平台上限)”并占用，返回单调递增的 fencing token；Redis 保存短期租约（续期），PostgreSQL `service_leases` 保存占用事实（invocationId 唯一）；`renew` 校验 token；`release` 只允许持有者释放；异步调用返回 202 后释放 Worker slot 但保留 Agent 占用，直到 Invocation 终态或安全过期并核对（PRD FR-09、§7.3）；租约过期不代表远程已停止：过期占用进入“待核对”，由 13 的核对流程确定终态后才释放。持有过期 token 的写入被拒绝（数据库条件 `lease_fence = token`）。
- 验收条件：并发测试：3 个 Worker 同时为 maxConcurrency=2 的 Agent 获取租约，最多 2 个成功，其余返回满载（AT-18）；旧 token 写入 Invocation 被拒绝；异步受理后占用仍计数直到终态。

### REQ-003 服务指标

- 业务规则：按 Agent 与小时窗口聚合：调用数、成功/失败/超时/未知结果/用户取消计数、端到端耗时 P50/P95、队列等待 P95、当前并发；成功率 = 成功 / 已确认终态且非用户取消（未知结果单列，PRD FR-15）；样本 < 5 时标记“样本不足”。
- 验收条件：构造 6 次终态调用（4 成功、1 失败、1 用户取消）时成功率 4/5；未知结果不计入分母但单独显示。

### REQ-004 开发者监控与调用记录

- 业务规则：`GET /api/v1/developer/agents/:id/metrics?from&to` 返回健康历史、指标与当前并发；`GET /api/v1/developer/invocations?agentId&status&from&to` 返回自有 Agent 的调用摘要（时间、状态、耗时、错误码、版本），不包含用户输入、输出内容与用户身份（PRD §2：开发者不默认查看调用上下文）。页面 `/developer/agents/:id/monitor`、`/developer/invocations`。
- 验收条件：开发者看不到他人 Agent 的指标（404）；调用摘要响应不含 input/output 字段。

## 待确认项

1. 探测间隔、失败阈值、DEGRADED 错误率阈值（30%）为 PRD 建议值或假设值。
2. 平台总并发上限与单 Agent 上限（27）为假设值。
3. 指标保留：小时聚合保留 90 天，原始探测记录保留 7 天（假设）。
