# 26 完整看板与运营后台增强（P1） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD、现有代码与前序目录设计。

- 图表：ECharts（来源：PRD §7.1）。
- 指标来源：10 `agent_metrics` 小时窗口、17 统计接口（来源：10、17 设计）。
- 权限：02 角色守卫与归属校验、06 多角色（来源：02 实现、06 设计）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。
- 管理端权限矩阵与审计拦截：18（来源：18 设计）。
- 能力字典：07；治理：10；熔断：21（来源：各目录设计）。
- 队列：BullMQ 队列名在 `packages/contracts/src/queues.ts`（来源：现有代码，13 更新）。
- 部署：Nginx 内网规则（来源：19 设计）。

## 设计项

- [ ] DES-001 趋势接口（关联 REQ-001）
  - 实现方案：`TrendsService` 按 metric 分派查询（metrics 表聚合或业务表按 date_trunc 聚合）；权限过滤在 SQL 条件中；按天聚合使用日表物化（定时任务从小时窗口汇总）。
  - 涉及文件：`apps/api/src/dashboard/trends.*`（新增）、`apps/worker/src/jobs/metrics-daily.ts`（新增）。
  - 接口与数据变化：`GET /dashboard/trends`；新增日聚合表。
  - 验证方式：`trends.int-spec.ts`（与 SQL 明细对比、越权）。
  - 完成证据：待开发
- [ ] DES-002 下钻与告警详情（关联 REQ-002、REQ-003）
  - 实现方案：图表点生成标准化列表查询参数；告警详情接口读取 18 告警表与关联资源。
  - 涉及文件：`apps/api/src/admin/alerts/*`（修改）、前端路由参数映射。
  - 接口与数据变化：`GET /admin/alerts/:id`。
  - 验证方式：`drilldown.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 页面（关联 REQ-004）
  - 实现方案：`features/dashboard/trends`：ECharts 封装组件（按需引入）、筛选栏、下钻跳转。
  - 涉及文件：`apps/web/src/features/dashboard/trends/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/dashboard-trends.spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 字典与治理配置（关联 REQ-005、REQ-006）
  - 实现方案：`ConfigVersion(type, version, payload, actorId, reason)` 通用版本表；读取取最新版本并缓存；变更发布 Redis `config:changed`，Worker 订阅 + 60 秒拉取兜底。
  - 涉及文件：schema、`apps/api/src/admin/config/*`（新增）、`packages/service-governance/src/config.ts`（新增）。
  - 接口与数据变化：`/admin/dictionaries/:type`、`/admin/governance`。
  - 验证方式：`admin-config.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-005 审核统计（关联 REQ-007）
  - 实现方案：基于 07 的审核记录聚合查询。
  - 涉及文件：`apps/api/src/admin/review-stats.*`（新增）。
  - 接口与数据变化：`GET /admin/review-stats`。
  - 验证方式：`review-stats.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-006 队列管理与二次认证（关联 REQ-008）
  - 实现方案：Bull Board 只读模式挂载于 `/api/v1/admin/queues-ui`；`StepUpGuard` 校验独立管理会话；Nginx 仅内网 allow。
  - 涉及文件：`apps/api/src/admin/queues/*`、`apps/api/src/auth/step-up.*`（新增）、`infra/nginx/*`（修改）。
  - 接口与数据变化：`POST /admin/step-up`。
  - 验证方式：`step-up.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-007 受控重放（关联 REQ-009）
  - 实现方案：`ReplayService` 按 kind 分派：Outbox 事件重置为 PENDING（保留原幂等键）；队列任务以原 jobId 重新入队；Invocation 只调用 13 核对流程。
  - 涉及文件：`apps/api/src/admin/replays/*`（新增）。
  - 接口与数据变化：`POST /admin/replays`、`GET /admin/replays`。
  - 验证方式：`replays.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-008 页面（关联 REQ-010）
  - 实现方案：四个管理页面复用 18 布局。
  - 涉及文件：`apps/web/src/pages/admin/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/admin-operations.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
