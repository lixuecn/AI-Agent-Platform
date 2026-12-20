# 21 熔断与受控故障切换（P1） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 治理：10 的健康评估、调用结果上报与指标（来源：10 设计）。
- 匹配与报价：12 `MatchingService`、11 报价与冻结扩展（来源：12/11 设计）。
- 编排：13 dispatch 终态处理、15 DAG 编排器（来源：13/15 设计）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 熔断器（关联 REQ-001）
  - 实现方案：`packages/service-governance/src/breaker/`：状态存 Redis（快速路径）+ `agent_breaker_events` 表（原因与快照）；`reportInvocationOutcome` 更新计数；12 硬过滤读取 `isOpen(agentId)`；半开令牌用 Redis `SET NX`。
  - 涉及文件：`packages/service-governance/src/breaker/*`（新增）、12 matching（修改）、schema。
  - 接口与数据变化：新增 `agent_breaker_events` 表。
  - 验证方式：`breaker.spec.ts`、`breaker.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 故障切换与确认（关联 REQ-002、REQ-003）
  - 实现方案：`FailoverService.onNodeFailed(nodeRunId)`：判定可切换 → 12 匹配候选 → 范围判定 → 自动切换（新 Assignment/Invocation，Outbox）或创建 `SwitchRequest`；确认接口补冻结（11）与外发确认（13 DataConsent 追加）后恢复编排；状态机增加 WAITING_CONFIRMATION。
  - 涉及文件：`apps/api/src/scheduler/failover/*`、`apps/web/src/features/switch-requests/*`（新增）、13 状态机（修改）。
  - 接口与数据变化：`switch_requests` 表与 3 个接口。
  - 验证方式：`failover.int-spec.ts`、`e2e/failover.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
