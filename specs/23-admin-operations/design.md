# 23 管理后台增强（P1） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 管理后台 P1 范围与 Bull Board 安全要求（来源：PRD FR-16、§10）。
- 价格版本保存、不可修改（来源：PRD FR-10）。
- 可复用模块：05 `ModelCatalog`（[05 design](../05-agent-runtime/design.md)）；03 `PriceVersion` 表与 `pricing.ts` schema；06 字典表、`disable`；02 `UserAdminService`、`AuditService`、密码校验；13 管理端模块与页面布局；14 Nginx 配置。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 模型可用性覆盖层（关联 REQ-001）
  - 实现方案：`ModelOverride`（provider、modelId、enabled、updatedBy、updatedAt；主键 (provider, modelId)）；`ModelCatalog` 计算可用性时合并覆盖层（缓存 30 秒，变更时通过 Redis 发布失效消息让 API/Worker 刷新）。`GET /admin/models`（目录 + 凭据是否配置 + 是否定价 + 覆盖状态）、`POST /admin/models/:provider/:modelId/{enable,disable}`。
  - 涉及文件：`schema.prisma`（修改）、`packages/agent-runtime/src/models/catalog.ts`（修改）、`apps/api/src/admin/admin-models.controller.ts`（新增）。
  - 接口与数据变化：新增 `model_overrides` 表与管理接口。
  - 验证方式：`admin-models.int-spec.ts`（停用后 /models、创建任务、市场离线）。
  - 完成证据：待开发
- [ ] DES-002 价格版本管理（关联 REQ-002）
  - 实现方案：`GET /admin/price-versions`、`POST /admin/price-versions {items, effectiveFrom?}`：Zod 校验 + 完整性检查（启用模型与启用工具均有单价）→ 插入新版本（version = max+1）→ 审计。`getActivePriceVersion` 已按 effectiveFrom 选择；缓存失效同 DES-001 机制。前端以当前版本为模板的可编辑表格。
  - 涉及文件：`apps/api/src/admin/admin-pricing.controller.ts`（新增）、`packages/database/src/repositories/usage.ts`（修改：缓存失效）、`apps/web/src/pages/admin/Pricing.tsx`（新增）。
  - 接口与数据变化：价格版本管理接口。
  - 验证方式：`admin-pricing.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 Bull Board（关联 REQ-003）
  - 实现方案：`@bull-board/api` + `@bull-board/express` 挂载于 `/api/v1/admin/queues-ui`；前置中间件：会话为 ADMIN 且持有有效 `admin_elevation` Cookie（`POST /admin/elevate {password}` 校验密码后签发，HttpOnly，15 分钟，服务端存 Redis）；Bull Board 的写操作经 express 中间件拦截记录审计。Nginx 中该路径 `allow` 内网网段、`deny all`。
  - 涉及文件：`apps/api/src/admin/{queues-ui.module.ts,elevation.controller.ts,elevation.guard.ts}`（新增）、`infra/nginx/default.conf`（修改）。
  - 接口与数据变化：`POST /admin/elevate`；管理队列 UI 路径。
  - 验证方式：`queues-ui.int-spec.ts`（无提升 403、普通用户 403、提升后 200、写操作审计）。
  - 完成证据：待开发
- [ ] DES-004 违规记录（关联 REQ-004）
  - 实现方案：`Violation`（id、targetType USER/AGENT、targetId、type、description、evidence Json、relatedJobId?、relatedRunId?、action（WARN/DISABLE_USER/DISABLE_AGENT/NONE）、auditLogId?、createdBy、createdAt）、`ViolationNote`（追加备注）；创建时在同一事务中调用对应处置服务并关联审计日志 ID。
  - 涉及文件：`schema.prisma`（修改）、`apps/api/src/admin/{admin-violations.controller.ts,admin-violations.service.ts}`、`apps/web/src/pages/admin/Violations.tsx`（新增）。
  - 接口与数据变化：`GET/POST /admin/violations`、`POST /admin/violations/:id/notes`。
  - 验证方式：`admin-violations.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-005 字典维护（关联 REQ-005）
  - 实现方案：字典表增加 `enabled`；`/admin/dictionaries` CRUD（删除前检查 `agents.category_id` 与 `tag_ids` 引用）；`GET /agent-dictionaries` 只返回启用项，Agent 详情按 ID 读取不受启用状态影响。
  - 涉及文件：`schema.prisma`（修改）、`apps/api/src/admin/admin-dictionaries.controller.ts`、`apps/web/src/pages/admin/Dictionaries.tsx`（新增）、`apps/api/src/agents/agents.service.ts`（修改）。
  - 接口与数据变化：字典管理接口。
  - 验证方式：`admin-dictionaries.int-spec.ts`；`e2e/admin-ops.spec.ts`（模型停用、价格版本、违规、字典）。
  - 完成证据：待开发

## 待确认项

1. **PRD 之外的依赖**：`@bull-board/api`、`@bull-board/express`（PRD 提到可接 Bull Board）。
2. 二次确认机制：同 requirements.md。
