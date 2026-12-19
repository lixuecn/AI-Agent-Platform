# 12 工作台 Dashboard — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- Dashboard 统计实际运行与积分流水，不使用写死值；用户只看有权限的数据；成功率口径（来源：PRD FR-13）。
- 图表库 ECharts（来源：PRD §7.1；P0 只用卡片，不引入图表）。
- 可复用模块：07 `jobs`/`runs` 表与列表筛选参数；03 `credit_ledger`、`CreditsController` 的筛选参数；06 `agents` 列表筛选；10 `runs.cancel_source`。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 统计接口（关联 REQ-001）
  - 实现方案：`DashboardService.getStats(userId, range)` 并行执行 5 条聚合查询（`Promise.all`）：agents `groupBy status`；jobs `groupBy status where createdAt in range`；runs 成功率 `COUNT(*) FILTER (WHERE status='SUCCEEDED')` / `COUNT(*) FILTER (WHERE status IN (...) AND NOT user-cancel)`，条件 `kind='JOB' AND finished_at in range AND owner_id=$1`；ledger `SUM(-delta_held) WHERE type='SETTLE'`（消耗部分）；最近任务。确保相关索引：`runs(owner_id, finished_at)`、`credit_ledger(user_id, type, created_at)`（本目录迁移补充）。响应附带 `range` 与 `successRateDefinition` 文案。
  - 涉及文件：`apps/api/src/dashboard/{dashboard.module.ts,dashboard.controller.ts,dashboard.service.ts}`、`packages/contracts/src/dashboard.ts`（新增）、`packages/database/prisma/schema.prisma`（修改索引）。
  - 接口与数据变化：`GET /api/v1/dashboard/stats`；新增 2 个索引。
  - 验证方式：`dashboard.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 工作台页面（关联 REQ-002）
  - 实现方案：`/dashboard`（登录后默认路由）：antd `Statistic` 卡片网格，成功率卡片 `Tooltip` + `QuestionCircleOutlined` 展示口径；卡片包裹 `Link` 携带筛选参数；`RangePicker` 与 URL 同步；最近任务 `List`。确认 07 任务列表、06 我的 Agent、03 流水页都从 URL 读取筛选参数（不支持的在本目录补齐）。
  - 涉及文件：`apps/web/src/features/dashboard/*`、`src/pages/Dashboard.tsx`（新增）；`src/pages/{Jobs,MyAgents,Credits}.tsx`（修改：URL 参数）。
  - 接口与数据变化：无。
  - 验证方式：Playwright `e2e/dashboard.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 统计口径：同 requirements.md。
