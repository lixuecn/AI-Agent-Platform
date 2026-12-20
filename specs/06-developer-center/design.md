# 06 开发者身份与开发者中心 — 设计

## 技术背景

> 技术背景来源：[AGENTS.md](../../AGENTS.md)（2026-12-20 按用户要求补写）、PRD 与现有代码。

- Monorepo：pnpm + Turborepo，包名 `@agent-studio/*`；`apps/api` 为 NestJS 12（ESM，NodeNext，相对导入带 `.js` 后缀）（来源：`apps/api/package.json`、[01 design](../01-project-skeleton/design.md)）。
- 角色现状（开发前）：Prisma `enum Role { USER DEVELOPER ADMIN }`，`User.roles Role[]` 多值数组；管理员守卫与 `assertOwned` 在 `apps/api/src/auth/`（来源：`packages/database/prisma/schema.prisma`、[02 design](../02-auth-account/design.md)）。
- 审计：`AuditLog` 表与 `apps/api/src/audit/`（来源：02 实现）。
- 前端：React + Vite + Ant Design + TanStack Query + React Hook Form + Zod，导航在 `apps/web/src/navigation.ts`，未实现页面用 `ComingSoon.tsx`（来源：`apps/web/src`）。
- 表：`developer_profiles(id, user_id, display_name, status, bio)`、`roles / user_roles`（来源：PRD §10）。
- 测试命令：`pnpm test`（Vitest，集成测试连 `agent_studio_test`）、`pnpm test:e2e`（Playwright）（来源：根 `package.json`）。

## 设计项

- [x] DES-001 多角色模型（关联 REQ-001）
  - 实现方案：沿用现有 `User.roles Role[]`（02 实现，默认 `[USER]`，不新建关联表）；`Role` 枚举增加 `REVIEWER`、`OPERATOR`；DEVELOPER 仅在 DES-002 的申请审核通过时授予。`RolesGuard` 支持“任一角色”判定；`assertOwned` 扩展为 `assertAccessible(resource, user, allowRoles?)`；前端角色中文名补充审核员、运维。
  - 涉及文件：`packages/database/prisma/schema.prisma`、迁移（新增）、`apps/api/src/auth/roles.guard.ts`、`packages/contracts/src/auth.ts`（修改）。
  - 接口与数据变化：枚举新增两种角色。
  - 验证方式：`roles.int-spec.ts`（多角色判定）；02 原有测试全部通过。
  - 完成证据：已完成。`Role` 增加 REVIEWER、OPERATOR（迁移 `20261220073103_developers`），继续使用 `User.roles` 数组；新增 `assertAccessible(resource, user, allowRoles)`；contracts 增加角色中文名与 `MANAGEMENT_ROLES`。`RolesGuard` 原本就是“任一角色”判定，没有改动。`roles.int-spec.ts` 7 项、`ownership.spec.ts` 5 项通过。
- [x] DES-002 开发者申请与资料（关联 REQ-002、REQ-003）
  - 实现方案：`DeveloperProfile`（userId 唯一、displayName 唯一（`citext` 或小写唯一索引）、bio、contactEmail、serviceIntro、status PENDING/APPROVED/REJECTED/REVOKED、reviewNote、reviewedBy、reviewedAt）。`DevelopersModule`：`GET/POST/PATCH /developers/me`；`DevelopersService.review(id, decision, note, reviewer)` 供 18 调用，通过时在同一事务内授予 DEVELOPER 角色并写审计。
  - 涉及文件：`apps/api/src/developers/*`（新增）、`packages/contracts/src/developers.ts`（新增）、schema 与迁移。
  - 接口与数据变化：新增 `developer_profiles` 表与 3 个接口。
  - 验证方式：`developers.int-spec.ts`。
  - 完成证据：已完成。**与原方案的差异**：
    - 新增 `revision` 列，审核与重新申请都按版本做条件更新。
    - 显示名唯一键由 contracts 的 `developerNameKey` 生成（近似 Unicode 大小写折叠），不使用 `citext`，也不加 CHECK 约束。
    - 写接口需要携带 `expectedUserId`、`expectedRevision`、`profileId`，防止跨标签页切换账号或旧表单误写。
    - 审核接口直接放在 `/admin/developer-applications`（REVIEWER 或 ADMIN），撤销仅限 ADMIN。
    - 新增 `GET /developers/:id`，用于资源级 404 判定（AT-02）。

    `developers.int-spec.ts` 18 项通过，详见 task.md TASK-002。
- [x] DES-003 开发者中心与接入文档页面（关联 REQ-004、REQ-005）
  - 实现方案：`/developer` 页面按申请状态渲染表单/状态/导航；`/docs/agent-protocol` 静态页面，示例 JSON 从 `@agent-studio/contracts` 的协议示例常量渲染（05 DES-001 提供），保证与 Schema 一致。
  - 涉及文件：`apps/web/src/pages/developer/*`、`apps/web/src/pages/docs/AgentProtocol.tsx`（新增）、`apps/web/src/navigation.ts`、`router.tsx`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/developer.spec.ts`；`protocol-examples.spec.ts`（示例通过 Schema 校验，位于 contracts）。
  - 完成证据：已完成。`/developer` 按申请状态渲染：申请表单、审核中、驳回（含重新提交）、已撤销、已通过（资料、修改表单、5 个入口，其中 4 个显示“即将上线”）。`/docs/agent-protocol` 是公开页面，示例 JSON 直接渲染 `PROTOCOL_EXAMPLES`。**与原方案的差异**：示例校验测试放在 `apps/web/test/protocol-examples.spec.tsx`，直接校验页面上渲染出的 JSON，而不是放在 contracts 包里。`developer.spec.ts` 12 项、`protocol-examples.spec.tsx` 2 项通过。

- [x] DES-004 导航与入口调整（关联 REQ-006）
  - 实现方案：更新 `NAV_ITEMS` 与 `PLACEHOLDER_ROUTES`（导航项支持按角色显示），旧路径重定向；个人设置页入口按角色渲染；同步更新 01 的 `e2e/shell.spec.ts` 与 02 的 `e2e/auth.spec.ts` 中涉及导航的断言。
  - 涉及文件：`apps/web/src/navigation.ts`、`apps/web/src/router.tsx`、`apps/web/src/pages/Profile.tsx`、`e2e/shell.spec.ts`、`e2e/auth.spec.ts`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/shell.spec.ts`、`e2e/developer.spec.ts`。
  - 完成证据：已完成。`NavItem` 改为 `roles`（路由守卫与导航显示）和 `showFor`（只控制导航显示）。导航为：工作台、Agent 市场、Jobs 大厅、工作流、开发者中心（开发者）、积分账户、管理后台（ADMIN、REVIEWER、OPERATOR）。`/my/agents` 与 `/my/agents/*` 重定向到 `/developer/agents`。个人设置入口按角色渲染。`navigation.spec.ts` 3 项通过，`shell.spec.ts`、`auth.spec.ts` 已更新并通过。

## 待确认项

1. 显示名唯一性使用小写唯一索引还是 `citext` 扩展：已按假设采用应用生成唯一键加普通唯一索引；CR 后改为近似 Unicode 大小写折叠（见 DES-002）。
2. 见 requirements.md 待确认项。
