# 17 工作台 Dashboard — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 数据来源：13 jobs/runs/invocations、14 artifacts、03/34 积分与奖励、10 health 与 agent_metrics、BullMQ 队列计数、11 对账结果（来源：各目录设计）。
- 角色：06 多角色守卫（来源：06 设计）。
- 前端：Ant Design Statistic/Card；路由 `/dashboard`（来源：现有导航）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 统计接口（关联 REQ-001、REQ-002、REQ-003）
  - 实现方案：`DashboardService` 三个视图方法，均为聚合 SQL（按用户/开发者过滤）；队列计数通过 BullMQ `getJobCounts` 与最老等待任务时间；视图权限由角色守卫按 `view` 参数判定。
  - 涉及文件：`apps/api/src/dashboard/*`（新增）、`packages/contracts/src/dashboard.ts`（新增）。
  - 接口与数据变化：`GET /dashboard/stats`。
  - 验证方式：`dashboard.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 工作台页面（关联 REQ-004）
  - 实现方案：`/dashboard` 页面：角色可用视图 Tab、卡片、日期范围与 URL 同步、跳转链接构造。
  - 涉及文件：`apps/web/src/pages/dashboard/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/dashboard.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
