# 22 完整数据看板（P1） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 图表：ECharts（来源：PRD §7.1）。
- 指标与权限要求（来源：PRD FR-13、§2）。
- 可复用模块：12 的 `DashboardService` 与口径文案、`/dashboard` 页面（[12 design](../12-dashboard/design.md)）；07 runs/node_runs；03 usage_records、credit_ledger；13 管理端布局；01 Redis 连接（BullMQ `Queue.getJobCounts`）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 分析接口（关联 REQ-001）
  - 实现方案：`AnalyticsService`：按 scope 构造基础过滤（user: `runs.owner_id`；developer: `agent_versions.agent_id IN (本人 Agent)`，同时覆盖 runs 与 node_runs；admin: 无），四类查询使用 `date_trunc(granularity)` 分组、`percentile_cont(0.95) WITHIN GROUP (ORDER BY duration)`；响应只含聚合字段（contracts 白名单 schema）；结果缓存 60 秒（Redis，键含 scope/用户/参数）。补充索引 `usage_records(created_at)`、`node_runs(agent_version_id, finished_at)`。
  - 涉及文件：`apps/api/src/analytics/{analytics.module.ts,analytics.controller.ts,analytics.service.ts,queries.ts}`、`packages/contracts/src/analytics.ts`（新增）、`schema.prisma`（修改索引）。
  - 接口与数据变化：`GET /analytics/*`。
  - 验证方式：`analytics.int-spec.ts`（三种视角权限、字段白名单、P95 对比、空样本 null）。
  - 完成证据：待开发
- [ ] DES-002 队列负载（关联 REQ-002）
  - 实现方案：`GET /admin/analytics/queues`：对 `agent-jobs`、`workflow-jobs`、`knowledge-jobs` 调用 `queue.getJobCounts('waiting','active','delayed','failed')`；等待时长趋势查询 `runs.started_at - runs.created_at` 按小时平均。
  - 涉及文件：`apps/api/src/admin/admin-analytics.controller.ts`（新增）。
  - 接口与数据变化：`GET /admin/analytics/queues`。
  - 验证方式：`admin-analytics.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 页面（关联 REQ-003）
  - 实现方案：`echarts-for-react`；`AnalyticsTab`（视角切换、筛选栏、图表网格），`onEvents.click` 跳转到 `/jobs?from&to&agentId`；`/admin/analytics` 复用组件并增加队列卡片；颜色同时配合图例文字与数据标签（可访问性）。
  - 涉及文件：`apps/web/src/features/analytics/*`、`src/pages/admin/Analytics.tsx`（新增）、`src/pages/Dashboard.tsx`、`src/router.tsx`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/analytics.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. **PRD 之外的依赖**：echarts-for-react（ECharts 的 React 封装）。
2. 预聚合策略：同 requirements.md。
