# 25 Agent 协作关系网络（P2） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 关系网络：区分设计依赖、实际调用、技能相似度；状态由执行与健康事件计算；大规模按需聚合；建议 AntV G6，与 React Flow 编辑器分开（来源：PRD FR-14、§7.1）。
- 可复用模块：09 `node_runs`、工作流版本图；21 `agent_embeddings`；11 `AgentHealthService`；Worker repeatable job 模式（10 DES-005）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 关系数据模型与聚合（关联 REQ-001）
  - 实现方案：`AgentRelation`（sourceAgentId、targetAgentId、type（COLLABORATION/DESIGN/SIMILARITY）、weight、lastAt、updatedAt；主键 (source, target, type)）；`AgentCollaborationRun`（sourceAgentId、targetAgentId、runId、ownerId、occurredAt）作为追溯明细；`AggregationCursor`（name、lastProcessedAt）。Worker 每 15 分钟：从游标起扫描新完成的工作流 Run，按图边和节点 Agent 版本生成协作明细并累加关系；设计依赖从已发布工作流版本重建；相似度用 pgvector 近邻查询 + 标签重合计算。
  - 涉及文件：`schema.prisma`（修改）、`apps/worker/src/maintenance/aggregate-network.ts`（新增）。
  - 接口与数据变化：新增 3 张表。
  - 验证方式：`aggregate-network.int-spec.ts`（协作边与追溯、相似边不生成协作边、增量游标）。
  - 完成证据：待开发
- [ ] DES-002 网络接口与权限（关联 REQ-002、REQ-003）
  - 实现方案：`NetworkService.getGraph(user, filters)`：节点集合 = 公开已发布 Agent ∪ 本人 Agent（管理员为全部）；边过滤：两端都在节点集合中；COLLABORATION 边对普通用户返回全局聚合次数（仅公开 Agent 对）与“本人次数”；节点超限时按分类聚合（簇节点 id `cluster:<categoryId>`）。追溯接口只返回 `owner_id = 当前用户` 的明细（管理员全部）。状态来自 `AgentHealthService`。
  - 涉及文件：`apps/api/src/network/{network.module.ts,network.controller.ts,network.service.ts}`、`packages/contracts/src/network.ts`（新增）。
  - 接口与数据变化：`GET /network`、`GET /network/edges/:source/:target`。
  - 验证方式：`network.int-spec.ts`（私有隔离、追溯只含本人 Run、簇聚合）。
  - 完成证据：待开发
- [ ] DES-003 网络页面（关联 REQ-003）
  - 实现方案：`@antv/g6` 力导向布局，边类型样式（实线 = 实际协作、虚线 = 设计依赖、点线 = 技能相似）+ 图例；`prefers-reduced-motion` 时关闭布局动画；节点/边点击 Drawer；筛选面板同步 URL。
  - 涉及文件：`apps/web/src/features/network/*`、`src/pages/Network.tsx`（新增）、`src/router.tsx`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/network.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. **PRD 之外的依赖**：无（AntV G6 为 PRD 建议）。
2. 阈值与可见范围：同 requirements.md。
