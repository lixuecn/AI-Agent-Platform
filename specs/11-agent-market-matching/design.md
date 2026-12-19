# 11 Agent 市场与自动匹配 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 市场 MVP 匹配：过滤已发布、权限满足、健康、能力与预算合格，再按标签匹配和历史质量排序；无匹配不得编造（来源：PRD FR-03）。
- 页面路由 `/`、`/agents`、`/agents/:id`；市场需移动端基础适配（来源：PRD §6）。
- 可复用模块：06 的 `Agent`/`AgentVersion`/字典表、`resolveRunnableVersion`、`agentDraftSchema`（[06 design](../06-agent-management/design.md)）；10 的 `getAgentCredibility`、`GET /agents/:id/reviews`；05 `ModelCatalog`；04 `Tool.enabled`；07 `JobsService.create`；02 `@Public()`。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 市场查询与在线状态（关联 REQ-001、REQ-002）
  - 实现方案：`MarketService.list`：Prisma 查询 `status=PUBLISHED, visibility=PUBLIC`，keyword 用 `ILIKE`（名称、简介；后续数据量大再加 pg_trgm 索引），`tagIds hasSome`，排序映射（price → 当前发布版本的 referenceCredits，冗余存于 Agent 表 `publishedReferenceCredits` 以便排序；rating → `agent_stats.avgRating` LEFT JOIN，NULL 排最后）。`AgentHealthService.getStatuses(agentIds)`：模型可用性（ModelCatalog）、工具启用（grants JOIN tools）、运行中计数（`runs` + `node_runs` 按 agent 分组，单次聚合查询），结果缓存 30 秒（Redis）。卡片序列化 `marketAgentCardSchema`。
  - 涉及文件：`apps/api/src/market/{market.module.ts,market.controller.ts,market.service.ts,agent-health.service.ts}`、`packages/contracts/src/market.ts`（新增）；`packages/database/prisma/schema.prisma`（修改：`agents.published_reference_credits`，06 的 approve/private 发布时同步写入——修改 `agents.service.ts`、`agent-review.service.ts`）。
  - 接口与数据变化：`GET /agents?scope=market`（06 的 `AgentsController.list` 按 scope 分派到 `MarketService.list`）；`agents` 增加 1 列。
  - 验证方式：`market.int-spec.ts`（可见性隔离、排序、筛选、字段一致）、`agent-health.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 详情与使用示例（关联 REQ-003）
  - 实现方案：06 的 `agentDraftSchema`/`agentPublishSchema` 增加 `examples: string[]`（≤ 3，每条 ≤ 500）并进入版本快照元数据；Agent 配置页增加“使用示例”区块。`GET /agents/:id` 非 owner 视图（修改 06 的 `AgentsController.getDetail` 分支，调用 `MarketService.getPublicDetail`）组装：版本快照中的公开字段（白名单，排除 systemPrompt、schema 原文以外的内部字段；输入字段说明从 inputSchema 的 `properties.*.description` 提取）、作者、信用、在线状态、工具名称。
  - 涉及文件：`packages/contracts/src/agents.ts`（修改）、`apps/web/src/features/agents/*`（修改）、`apps/api/src/market/market.service.ts`（追加）。
  - 接口与数据变化：`GET /agents/:id` 非 owner 视图扩展；Agent 元数据新增 examples。
  - 验证方式：`market-detail.int-spec.ts`（不含 systemPrompt、非公开 404、示例随版本）。
  - 完成证据：待开发
- [ ] DES-003 自动匹配（关联 REQ-004）
  - 实现方案：`MatchingService.match(userId, {description, categoryId, tagIds, budget})`：SQL 预过滤候选（发布、可见性/自动接单/本人、参考积分 ≤ 预算、分类）→ 应用层逐个 `resolveRunnableVersion` 与健康过滤 → 标签命中（tagIds 交集；无 tagIds 时对 description 做小写包含匹配标签名）→ 打分排序 → 前 5，返回 `MatchResult{agentId, version, score, basis:{matchedTags, successRate, rating, referenceCredits, withinBudget}}`。`JobsService.create` 增加 `mode=auto`：调用 match 取第一名，`job.matchBasis` 写入依据（`jobs` 新增 `match_basis` Json 列），后续同 agent 模式；空结果抛 `NO_MATCHING_AGENT`（422）。
  - 涉及文件：`apps/api/src/matching/{matching.module.ts,matching.controller.ts,matching.service.ts}`（新增）、`apps/api/src/jobs/jobs.service.ts`（修改）、`packages/contracts/src/jobs.ts`（修改）、`schema.prisma`（修改）。
  - 接口与数据变化：`POST /agents/match`；`POST /jobs` 支持 auto；`jobs.match_basis`。
  - 验证方式：`matching.spec.ts`（打分纯函数）、`matching.int-spec.ts`（预算过滤、私有隔离、无匹配、依据字段）、`jobs-auto.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 首页热门（关联 REQ-005）
  - 实现方案：`GET /market/featured`：近 30 天 `kind=JOB` 的 Run（含节点运行）按 Agent 计数取前 8 个公开已发布 Agent，不足按 `publishedAt` 补齐；Redis 缓存 5 分钟。
  - 涉及文件：`apps/api/src/market/market.service.ts`（追加）、`apps/web/src/pages/Home.tsx`（修改）。
  - 接口与数据变化：`GET /market/featured`。
  - 验证方式：`featured.int-spec.ts`；E2E 首页。
  - 完成证据：待开发
- [ ] DES-005 市场页面（关联 REQ-003.04、REQ-004.03、REQ-006）
  - 实现方案：`/agents`：筛选状态同步到 URL 查询参数（可分享、刷新保持）；antd `Row/Col` 响应式（xs=24、md=12、lg=8）；`AgentCard`。`/agents/:id`：详情 + 评价分页 + 运行按钮（未登录跳 `/login?returnTo=/agents/:id`）。`/jobs/new` 增加“自动匹配”选项与候选预览（`useDebouncedValue` 500 ms 调用 `/agents/match`）。
  - 涉及文件：`apps/web/src/features/market/*`、`src/pages/{Market,AgentDetail}.tsx`（新增）、`src/pages/{Home,JobNew}.tsx`、`src/router.tsx`（修改）。
  - 接口与数据变化：无。
  - 验证方式：Playwright `e2e/market.spec.ts`（含移动视口）。
  - 完成证据：待开发

## 待确认项

1. 为支持价格排序在 `agents` 表冗余当前发布版本的参考积分（发布时同步）。
2. 关键字匹配为简单包含匹配，语义检索在 P1（21）实现。
3. 匹配规则与阈值：同 requirements.md。
