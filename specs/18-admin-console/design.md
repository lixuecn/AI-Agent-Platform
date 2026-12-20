# 18 管理后台（基础） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 现有：`apps/api/src/audit/`、管理员守卫、03 的 `adjust`/`reverse`/`reconcile` 与 `/credits` 管理接口雏形（来源：02/03 实现）。
- 角色：06 多角色与 `RolesGuard`（来源：06 设计）。
- 服务方法：06 `review`、07 `approve/reject/disable/enable`、13 取消与 Invocation 状态、10 人工处理、10 健康与指标、11 对账（来源：各目录设计）。
- 前端：Ant Design ProTable 不在依赖中，使用 antd Table（来源：`apps/web/package.json`）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 权限矩阵与审计拦截（关联 REQ-001）
  - 实现方案：`AdminRoles` 装饰器声明每个接口允许的角色；`AdminAuditInterceptor` 对写接口强制 `reason` 并写审计；响应 DTO 白名单脱敏。
  - 涉及文件：`apps/api/src/admin/{admin-roles.ts,admin-audit.interceptor.ts}`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`admin-access.int-spec.ts`（角色矩阵）。
  - 完成证据：待开发
- [ ] DES-002 用户、开发者与 Agent 审核（关联 REQ-002、REQ-003）
  - 实现方案：`AdminUsersController`、`AdminDevelopersController`、`AdminAgentsController`（审核队列、差异计算：版本快照 JSON diff、approve、reject、disable、enable）。
  - 涉及文件：`apps/api/src/admin/{users,developers,agents}/*`（新增/修改）。
  - 接口与数据变化：`/admin/users*`、`/admin/developers*`、`/admin/agents*`。
  - 验证方式：`admin-review.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 执行查询、取消与核对（关联 REQ-004、REQ-005）
  - 实现方案：`AdminRunsController`（查询、取消）、`AdminInvocationsController`（reconcile：条件更新 `status='UNKNOWN'`，写证据与审计，调用 13 节点终态处理与费用释放）、`AdminHealthController`。
  - 涉及文件：`apps/api/src/admin/{runs,invocations,health}/*`（新增）。
  - 接口与数据变化：`/admin/runs*`、`/admin/invocations/:id/reconcile`、`/admin/health`。
  - 验证方式：`admin-runs.int-spec.ts`、`admin-reconcile.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 积分、人工处理、举报、告警与审计（关联 REQ-006、REQ-007、REQ-008）
  - 实现方案：复用 03/34 仓储；`AdminQueueController`（人工处理）；告警查询聚合 + `AlertAck` 表；审计查询。
  - 涉及文件：`apps/api/src/admin/{credits,manual,reports,alerts,audit}/*`（新增/修改）。
  - 接口与数据变化：对应接口与 `alert_acks` 表。
  - 验证方式：`admin-ops.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-005 管理端页面（关联全部）
  - 实现方案：`/admin` 布局按角色显示菜单：用户、开发者审核、Agent 审核、执行查询、未知结果、健康、积分、人工处理、举报、告警、审计。
  - 涉及文件：`apps/web/src/pages/admin/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/admin.spec.ts`（审核通过开发者与 Agent、核对未知结果、积分调整）。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
