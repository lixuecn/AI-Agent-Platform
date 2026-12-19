# 13 管理后台（基础） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 管理后台 P0：用户管理、Agent 基础审核/下架、任务和 Run 查询、积分流水及调整、错误告警；手动重试、禁用、积分调整、权限变更记录操作者、时间、原因与结果；日志脱敏（来源：PRD FR-16）。
- 后台 RBAC 与对象级权限（来源：PRD §10）。
- UI：Ant Design（表格/表单类后台页面）（来源：PRD §7.1，用户确认）。
- 可复用模块：02 `RolesGuard`、`UserAdminService`、`AuditService`、`redact`；03 `adjust`/`reverse`/`reconcile`；06 `AgentReviewService`、`disable/enable`；07 `JobsService.retry`、`createRunForJob`、`RunsService`；10 `RedoResolutionService`；08 快照读取。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 管理模块骨架与审计约定（关联 REQ-001）
  - 实现方案：`AdminModule` 下所有控制器类级 `@Roles('ADMIN')`；`AdminReasonSchema`（5–500）用于所有写请求体；`@AuditRead('resource')` 拦截器记录敏感读取；序列化统一走 `admin-redact.ts`：Run/工具调用只保留摘要，配置中的 `systemPrompt` 默认移除（审核详情接口例外，显式标注）。
  - 涉及文件：`apps/api/src/admin/{admin.module.ts,admin-redact.ts,audit-read.interceptor.ts}`、`packages/contracts/src/admin.ts`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`admin-access.int-spec.ts`（普通用户访问全部管理路由 403，用路由表自动遍历）。
  - 完成证据：待开发
- [ ] DES-002 用户与 Agent 管理（关联 REQ-002、REQ-003）
  - 实现方案：`AdminUsersController`：`GET /admin/users`、`GET /admin/users/:id`、`POST /admin/users/:id/{disable,enable}`。`AdminAgentsController`：`GET /admin/agent-reviews`、`GET /admin/agent-reviews/:versionId`（完整配置 + 与已发布版本的 JSON 差异，用 `jsondiffpatch` 在前端渲染）、`POST /admin/agent-reviews/:versionId/{approve,reject}`、`POST /admin/agents/:id/{disable,enable}`（`disabledByAdmin`）。
  - 涉及文件：`apps/api/src/admin/{admin-users.controller.ts,admin-agents.controller.ts,admin-agents.service.ts}`（新增）。
  - 接口与数据变化：上述接口。
  - 验证方式：`admin-users.int-spec.ts`、`admin-agents.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 任务、Run 查询与受控重试（关联 REQ-004）
  - 实现方案：`AdminJobsController`：`GET /admin/jobs`（筛选：jobId、runId、email、status、时间）、`GET /admin/jobs/:id`、`GET /admin/runs/:id`（脱敏 + 审计读取）、`POST /admin/jobs/:id/retry {reason, platformBearsCost}`：复用 `createRunForJob`，Run 新增 `chargePolicy`（NORMAL/PLATFORM）列，07 的结果处理在 PLATFORM 时以 consumed=0 释放（修改 `result-handler.ts`）。
  - 涉及文件：`apps/api/src/admin/{admin-jobs.controller.ts,admin-jobs.service.ts}`（新增）、`apps/worker/src/run-lifecycle/result-handler.ts`（修改）、`schema.prisma`（修改：`runs.charge_policy`）。
  - 接口与数据变化：上述接口；`runs.charge_policy`。
  - 验证方式：`admin-jobs.int-spec.ts`（跨用户查询、脱敏、重试、进行中 409、平台承担时释放为 0）。
  - 完成证据：待开发
- [ ] DES-004 积分管理（关联 REQ-005）
  - 实现方案：`AdminCreditsController`：`GET /admin/credits/ledger?userId&...`、`POST /admin/credits/adjust {userId, delta, reason}`（业务键 `admin:<uuid>`，由请求幂等键派生）、`POST /admin/credits/ledger/:id/reverse {reason}`、`GET /admin/credits/reconcile`；均在同事务写审计。
  - 涉及文件：`apps/api/src/admin/{admin-credits.controller.ts,admin-credits.service.ts}`（新增）。
  - 接口与数据变化：上述接口。
  - 验证方式：`admin-credits.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-005 重做申请、告警、审计查询（关联 REQ-006、REQ-007、REQ-008）
  - 实现方案：`GET /admin/redo-requests?status`、`POST /admin/redo-requests/:id/resolve {action, note}`；`GET /admin/alerts`：聚合查询（FAILED Run 按 errorCode 计数与最近明细、`errorCode='WORKER_LOST'`、`outbox_events.status='FAILED'`、`reconcile()` 结果），已处理标记存 `AlertAck`（kind、refId、ackBy、note、createdAt）表；`POST /admin/alerts/ack`；`GET /admin/audit-logs`。
  - 涉及文件：`apps/api/src/admin/{admin-redo.controller.ts,admin-alerts.controller.ts,admin-alerts.service.ts,admin-audit.controller.ts}`（新增）、`schema.prisma`（修改：`alert_acks`）。
  - 接口与数据变化：上述接口；新增 `alert_acks` 表。
  - 验证方式：`admin-redo.int-spec.ts`、`admin-alerts.int-spec.ts`、`admin-audit.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-006 管理端页面（关联 REQ-001–REQ-008）
  - 实现方案：`/admin` 独立布局（侧边菜单：用户、Agent 审核、任务与 Run、积分、重做申请、告警、审计日志），`RequireRole('ADMIN')`；所有写操作弹出“填写原因”Modal + 二次确认；表格服务端分页与筛选；审核详情用 `jsondiffpatch` HTML formatter 展示差异。
  - 涉及文件：`apps/web/src/features/admin/*`、`src/layouts/AdminLayout.tsx`、`src/pages/admin/*.tsx`（新增）、`src/router.tsx`（修改）。
  - 接口与数据变化：无。
  - 验证方式：Playwright `e2e/admin.spec.ts`（审核通过 → 市场可见；停用用户；积分调整；处理重做申请）。
  - 完成证据：待开发

## 待确认项

1. **PRD 之外的依赖**：jsondiffpatch（审核时展示版本配置差异）。
2. 为支持“平台承担费用”的受控重试，`runs` 新增 `charge_policy` 列并修改 Worker 结果处理。
3. 其余同 requirements.md。
