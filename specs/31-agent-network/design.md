# 31 全局 Agent 关系网络（P2） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 图形：AntV G6（来源：PRD §7.1）。
- 数据来源：15 工作流版本与 NodeRun、07 能力字典、10 健康状态（来源：各目录设计）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 关系聚合（关联 REQ-001）
  - 实现方案：`network_edges(sourceAgentId, targetAgentId, type, windowDay, count, successCount, lastAt)` 每日聚合任务；相似度边在发布事件时计算（Jaccard）；查询按角色过滤。
  - 涉及文件：schema、`apps/worker/src/jobs/network-aggregate.ts`、`apps/api/src/network/*`（新增）。
  - 接口与数据变化：`GET /network`。
  - 验证方式：`network.int-spec.ts`（回溯、隐私阈值）。
  - 完成证据：待开发
- [ ] DES-002 页面（关联 REQ-002）
  - 实现方案：`features/network`：G6 图组件、图例、筛选栏、详情侧栏、列表替代视图。
  - 涉及文件：`apps/web/src/pages/network/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/network.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
