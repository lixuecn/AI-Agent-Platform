# 21 市场增强：收藏、语义检索与智能路由（P1） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- P1：语义向量检索、智能路由、负载和质量综合排序（来源：PRD FR-03）；向量检索 pgvector（来源：PRD §7.1）。
- 可复用模块：18 的 `EmbeddingProvider` 与 pgvector 扩展（[18 design](../18-knowledge-base/design.md)）；11 的 `MarketService`、`MatchingService`、`AgentHealthService`（[11 design](../11-agent-market-matching/design.md)）；10 `getAgentCredibility`；07 Outbox/Worker。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 收藏（关联 REQ-001）
  - 实现方案：`AgentFavorite`（userId、agentId、createdAt，主键 (userId, agentId)）；接口使用 `upsert`/`deleteMany` 实现幂等；可见性校验复用 06 详情访问规则；市场列表在登录状态下 LEFT JOIN 返回 `favorited`。
  - 涉及文件：`schema.prisma`（修改）、`apps/api/src/favorites/{favorites.module.ts,favorites.controller.ts,favorites.service.ts}`（新增）、`apps/api/src/market/market.service.ts`（修改）、`apps/web/src/features/market/*`（修改）、`src/pages/Favorites.tsx`（新增）。
  - 接口与数据变化：`PUT/DELETE /agents/:id/favorite`、`GET /me/favorites`。
  - 验证方式：`favorites.int-spec.ts`；`e2e/favorites.spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 Agent 语义索引与混合搜索（关联 REQ-002）
  - 实现方案：`AgentEmbedding`（agentVersionId 主键、agentId、embedding vector、createdAt）；06 的版本生效（approve、private 发布）后写 Outbox `agent.embed` → Worker 调用 Embedding 写入（失败按 Outbox 重试）。混合检索：`score = 0.7 * (1 - cosine_distance) + 0.3 * keywordHit`，SQL 中先按可见性过滤（当前发布版本 + PUBLIC + PUBLISHED）再按向量排序取前 200，应用层合并关键字命中后分页。
  - 涉及文件：`schema.prisma`（修改）、`apps/worker/src/agent-embed/processor.ts`（新增）、`apps/api/src/agents/{agents.service.ts,agent-review.service.ts}`（修改：写 Outbox）、`apps/api/src/market/market.service.ts`（修改）。
  - 接口与数据变化：新增 `agent_embeddings` 表；Outbox 类型 `agent.embed`。
  - 验证方式：`agent-embed.int-spec.ts`（模拟 Embedding 下同义检索、可见性隔离）。
  - 完成证据：待开发
- [ ] DES-003 智能路由（关联 REQ-003）
  - 实现方案：`scoreCandidate(features, weights)` 纯函数，`features = {semantic, tagHit, successRate, rating, load, price}`（缺失值按 0.5）；权重来自 `MATCH_WEIGHTS` JSON 配置；`MatchingService` 在过滤后计算各分项并返回 `basis.components`。负载来自 `AgentHealthService` 的运行中计数。
  - 涉及文件：`apps/api/src/matching/{scoring.ts,matching.service.ts}`（新增/修改）、`packages/contracts/src/market.ts`（修改依据结构）。
  - 接口与数据变化：`POST /agents/match` 依据字段扩展。
  - 验证方式：`scoring.spec.ts`（忙碌/空闲排序、权重变化）、`matching.int-spec.ts` 回归。
  - 完成证据：待开发

## 待确认项

1. 权重与费用归属：同 requirements.md。
