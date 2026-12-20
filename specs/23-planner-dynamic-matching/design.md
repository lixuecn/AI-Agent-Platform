# 23 AI Planner 与动态匹配（P1，语义匹配 P2） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD、现有代码与前序目录设计。

- 内部用量计价：03 的 `price_versions`（模型 Token 单价）与 `usage_records`（来源：03 实现）。
- 校验与报价：15 `validate`、13 报价、11 计算；外部 Planner 通过 09 网关调用（来源：各目录设计）。
- 模型调用：平台内部模型网关（可参考 [28](../28-hosted-agents/design.md) 设计，最小实现只需单一 OpenAI 兼容 chat 调用 + JSON 输出）（来源：28 设计）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。
- 匹配：12 `MatchingService`（硬过滤 + 加权评分）（来源：12 设计）。
- 指标与负载：10 `agent_metrics` 与并发租约（来源：10 设计）；熔断排除：21（来源：21 设计）。
- 数据库：PostgreSQL + Prisma（来源：`packages/database`）；向量能力 pgvector 为 P2 新依赖（来源：PRD FR-08 P2）。

## 设计项

- [ ] DES-001 Planner 服务与计划 Schema（关联 REQ-001、REQ-003）
  - 实现方案：`packages/contracts/src/plan.ts`（计划 Zod Schema）；`apps/api/src/planner/`：`InternalPlanner`（固定系统指令、JSON 模式输出、超时、记录内部用量）、`ExternalPlanner`（09 网关调用能力 `plan.decompose` 的 Agent）、`PlannerService` 解析与重试。
  - 涉及文件：`packages/contracts/src/plan.ts`、`apps/api/src/planner/*`（新增）、`env.ts`（PLANNER_*）。
  - 接口与数据变化：`POST /jobs/plan`。
  - 验证方式：`planner.int-spec.ts`（合法、非法、注入用例，使用模拟模型）。
  - 完成证据：待开发
- [ ] DES-002 计划转换与报价（关联 REQ-002）
  - 实现方案：`planToWorkflow(plan)` → 15 校验 → 13 报价 `mode:"plan"`（报价快照保存临时定义）。
  - 涉及文件：`apps/api/src/jobs/plan-quote.ts`（新增）。
  - 接口与数据变化：报价请求增加 plan 模式。
  - 验证方式：`plan-quote.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 智能拆解页面（关联 REQ-004）
  - 实现方案：`/jobs/new` 新模式，复用 15 只读图组件与节点编辑抽屉。
  - 涉及文件：`apps/web/src/features/planner/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/planner.spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 动态评分（关联 REQ-005）
  - 实现方案：`ScoringModel` 版本表（权重、平滑参数）；`FactorSnapshot` 在报价时保存；12 评分函数改为纯函数 `score(candidate, snapshot, model)`。
  - 涉及文件：`apps/api/src/market/matching/scoring.ts`（修改）、schema。
  - 接口与数据变化：报价快照增加 `scoringVersion`、`factors`。
  - 验证方式：`scoring.spec.ts`（可复现、满载、样本不足）。
  - 完成证据：待开发
- [ ] DES-005 语义匹配（P2，关联 REQ-006）
  - 实现方案：pgvector 扩展 + `agent_embeddings(agentVersionId, vector)`；发布事件触发嵌入任务；搜索混合打分。
  - 涉及文件：schema/迁移、`apps/worker/src/jobs/embed-agent.ts`、`apps/api/src/market/search.ts`（新增/修改）。
  - 接口与数据变化：`GET /agents?q=` 支持语义。
  - 验证方式：`semantic-search.int-spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
