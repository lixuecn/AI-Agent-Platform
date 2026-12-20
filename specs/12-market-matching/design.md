# 12 Agent 市场与规则匹配 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 后端模块：`apps/api/src/marketplace/`、`apps/api/src/scheduler/`（匹配）（来源：PRD §7.4）。
- 数据来源：07 的 `agents`/`agent_versions`/`agent_capabilities` 与可执行判定；10 的健康状态、并发计数与 `getAgentQuality`；11 的价格版本与平台费；16 的评价统计（未完成前按样本不足处理）。
- 前端：React + Ant Design + TanStack Query；首页 `apps/web/src/pages/Home.tsx` 已存在（来源：现有代码）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 市场查询与详情（关联 REQ-001、REQ-002）
  - 实现方案：`MarketplaceService.list`：基于 agents(status, visibility) 与 agent_capabilities 索引查询当前版本，联表健康与指标快照；cursor = (sortKey, id) 编码；`detail` 返回白名单 DTO（从版本快照提取 Schema 字段说明，去除地址与凭据）。`GET /agents`、`GET /agents/:id`、`GET /market/featured` 标记 `@Public`。
  - 涉及文件：`apps/api/src/marketplace/*`（新增）、`packages/contracts/src/marketplace.ts`（新增）。
  - 接口与数据变化：3 个公开接口。
  - 验证方式：`marketplace.int-spec.ts`（可见性、字段白名单、排序、分页）。
  - 完成证据：待开发
- [ ] DES-002 规则匹配（关联 REQ-003）
  - 实现方案：`packages/orchestration/src/matching/`（或 `apps/api/src/scheduler/matching/`）：`hardFilter(candidate, req)` 返回通过或原因码；`score(candidate, req)` 纯函数返回分量与总分；`rank` 稳定排序；`MatchingService.match(req)` 组装候选数据（一次查询批量取健康、并发、质量、价格）并输出候选与过滤原因统计。输入兼容用 Ajv 编译的版本 inputSchema。
  - 涉及文件：`apps/api/src/scheduler/matching/*`（新增）。
  - 接口与数据变化：服务方法供 13 调用（P0 不单独暴露匹配接口；报价接口见 13）。
  - 验证方式：`matching.spec.ts`（评分纯函数、tie-break、权重和）、`matching.int-spec.ts`（硬过滤）。
  - 完成证据：待开发
- [ ] DES-003 首页与市场页面（关联 REQ-004）
  - 实现方案：改造 `Home.tsx`；新增 `pages/agents/{MarketPage,AgentDetailPage}.tsx`、`features/marketplace/*`（卡片、筛选栏、健康标签、样本不足提示）；登录后回跳沿用 02 的 `redirect` 参数。
  - 涉及文件：`apps/web/src/pages/Home.tsx`（修改）、`apps/web/src/pages/agents/*`、`apps/web/src/features/marketplace/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/marketplace.spec.ts`（含移动视口）。
  - 完成证据：待开发

## 待确认项

1. 匹配代码位置：PRD §7.4 有 `apps/api/src/scheduler/` 与 `packages/orchestration/`；假设匹配在 API 的 scheduler 模块，DAG 编排在 `packages/orchestration`（15）。
