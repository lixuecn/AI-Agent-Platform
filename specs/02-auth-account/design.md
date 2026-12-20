# 02 用户认证与个人中心 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 和 [01-project-skeleton/design.md](../01-project-skeleton/design.md) 的约定。

- 后端 NestJS，接口前缀 `/api/v1`，统一错误结构（来源：PRD §7.1、§11；01 DES-002）。
- 认证方式：PRD 允许“安全会话或短期 Access Token + 可撤销刷新”，本设计选择服务端会话（来源：PRD §11；选择理由见 DES-002）。
- 安全：密码安全哈希、登录限流、会话撤销、RBAC、对象级权限、必要时 CSRF（来源：PRD §12 安全需求）。
- 数据：`users`、`audit_logs` 表字段（来源：PRD §10）；UUID 主键（来源：PRD §10 约束；01 DES-005）。
- 前端：React + Ant Design + React Hook Form + Zod + TanStack Query（来源：PRD §7.1）。
- 可复用模块（01 交付后存在）：`apps/api/src/common/errors/*`、`common/zod-validation.pipe.ts`、`infra/prisma.service.ts`、`infra/redis.service.ts`、`packages/agent-runtime/src/storage/*`、`apps/web/src/lib/api-client.ts`、`components/state/*`。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [x] DES-001 数据模型（关联 REQ-001、REQ-002、REQ-003、REQ-006、REQ-007）
  - 实现方案：Prisma 新增模型：
    - `User`：id、email（唯一，存小写）、passwordHash、nickname、avatarKey?、roles（`Role[]` 枚举数组：USER、DEVELOPER、ADMIN；默认 `[USER]`，注册只授予 USER，管理员 CLI 授予 USER + ADMIN）、status（ACTIVE、DISABLED）、createdAt、updatedAt。
    - `Session`：id、userId、tokenHash（sha256，唯一）、expiresAt、lastSeenAt、ip、userAgent、createdAt；索引 userId。
    - `PasswordResetToken`：id、userId、tokenHash（唯一）、expiresAt、usedAt?。
    - `AuditLog`：id、actorId?、action、resourceType、resourceId?、metadata Json、requestId?、createdAt；索引 (resourceType, resourceId)、actorId。
  - 涉及文件：`packages/database/prisma/schema.prisma`（修改）、新迁移目录（新增）。
  - 接口与数据变化：新增 4 张表。
  - 验证方式：迁移集成测试；唯一约束测试。
  - 完成证据：TASK-001 完成；迁移 `20261219100815_auth_account`，database 测试 9/9。补充：PasswordResetToken 增加 createdAt 与 userId 索引；Session/PasswordResetToken 随用户级联删除；AuditLog 的 actorId 不设外键，用户删除后审计仍保留。
- [x] DES-002 会话与 CSRF（关联 REQ-002）
  - 实现方案：选择数据库会话而非 JWT：同域部署（Nginx 统一入口）下 Cookie 最简单，撤销即时生效，满足 PRD“会话撤销”。登录时生成 32 字节随机 token，Cookie 存原文，库中存 sha256。`SessionGuard`（全局）解析 Cookie → 查 Session（未过期）→ 查 User（ACTIVE）→ `req.user`；`lastSeenAt` 每 5 分钟最多写一次；剩余不足 1 天时延长 7 天并重设 Cookie。`@Public()` 装饰器标记公开接口。`CsrfGuard`：非安全方法比较 `X-CSRF-Token` 与 `csrf_token` Cookie（`timingSafeEqual`），登录/注册/忘记密码/重置接口标注 `@SkipCsrf()`。前端 api-client 自动从 Cookie 读取并带上该请求头。
  - 涉及文件：`apps/api/src/auth/{auth.module.ts,auth.controller.ts,auth.service.ts,session.service.ts,session.guard.ts,csrf.guard.ts,decorators.ts}`（新增）；`apps/web/src/lib/api-client.ts`（修改）。
  - 接口与数据变化：`POST /auth/register|login|logout`。
  - 验证方式：`apps/api/test/auth.int-spec.ts`、`csrf.int-spec.ts`。
  - 完成证据：TASK-004 完成；`auth.int-spec.ts` 19/19、`csrf.int-spec.ts` 6/6、`auth-hardening.int-spec.ts` 通过。与设计的差异：CSRF 只对已登录请求校验（未登录请求没有可被冒用的会话），因此忘记/重置密码无需 `@SkipCsrf`，登录、注册仍显式标注；新增 `@SkipSession()`，健康检查不解析会话；登录创建会话时在事务中 `SELECT … FOR UPDATE` 锁用户行并复核密码哈希与状态，与重置/修改密码、停用账户串行化；默认不信任代理头，新增 `TRUST_PROXY`。
- [x] DES-003 密码与限流（关联 REQ-001、REQ-002.01、REQ-003）
  - 实现方案：`argon2`（argon2id，默认参数）。`RateLimiter`（Redis 固定窗口：`INCR` + `EXPIRE`）通用工具，键：`rl:login:email:<hash>`、`rl:login:ip:<ip>`、`rl:register:ip:<ip>`、`rl:forgot:email:<hash>`；登录成功清除该邮箱的失败计数。错误密码与不存在邮箱都执行一次 argon2 verify（对不存在邮箱用固定假哈希），保证耗时接近。重置令牌：32 字节随机，库存 sha256，链接 `${WEB_BASE_URL}/reset-password?token=`。`MailService` 接口 + `LogMailTransport`（开发/测试，测试中可读取最近邮件）+ `SmtpMailTransport`（nodemailer）。
  - 涉及文件：`apps/api/src/auth/password.service.ts`、`common/rate-limiter.ts`、`mail/{mail.module.ts,mail.service.ts,log.transport.ts,smtp.transport.ts}`（新增）。
  - 接口与数据变化：`POST /auth/password/forgot`、`POST /auth/password/reset`、`PUT /users/me/password`；环境变量 `MAIL_TRANSPORT`、`SMTP_URL`、`MAIL_FROM`、`WEB_BASE_URL`。
  - 验证方式：`password-reset.int-spec.ts`、`rate-limit.int-spec.ts`、`rate-limiter.spec.ts`。
  - 完成证据：TASK-003、TASK-005 完成；`password-reset.int-spec.ts` 8/8、`rate-limiter.int-spec.ts` 3/3、`mail.spec.ts` 3/3。与设计的差异：密码哈希用 `@node-rs/argon2`（`argon2` 无 Intel Mac 预编译包，本机无法编译；同为 argon2id）；登录改为先原子预占一次尝试再校验，成功后清零邮箱计数并退还 IP 计数；生产环境禁止 log 邮件传输；限流器测试为集成测试 `rate-limiter.int-spec.ts`（需真实 Redis），非设计中的 `rate-limiter.spec.ts`。
- [x] DES-004 个人资料与头像（关联 REQ-004）
  - 实现方案：`UsersController`：`GET/PATCH /users/me`、`POST /users/me/avatar`；`UserDto` 白名单序列化（contracts 中的 Zod schema `userSummarySchema`）。头像用 multer 内存存储，限制 2 MB；`file-type` 检测魔数，只允许 png/jpeg/webp；存储 key `avatars/<yyyy>/<mm>/<uuid>`；`GET /users/:id/avatar` 公开读取（只返回头像，不暴露其他信息）。
  - 涉及文件：`apps/api/src/users/{users.module.ts,users.controller.ts,users.service.ts}`、`packages/contracts/src/users.ts`（新增）。
  - 接口与数据变化：`GET/PATCH /users/me`、`POST /users/me/avatar`、`GET /users/:id/avatar`。
  - 验证方式：`users.int-spec.ts`（字段白名单、头像类型伪装拒绝）。
  - 完成证据：TASK-007 完成；`users.int-spec.ts` 6/6。与设计的差异：头像上传直接调用 multer（而非 Nest FileInterceptor），以便把大小/字段错误统一映射为 400 INVALID_FILE；`userSummarySchema` 以 TypeScript 接口 `UserSummary` + `toUserSummary()` 白名单函数实现；存储故障映射为 503 STORAGE_UNAVAILABLE，仅对象缺失为 404。
- [x] DES-005 权限基础设施（关联 REQ-005、REQ-006）
  - 实现方案：`@Roles(...roles)` + `RolesGuard`；`assertOwned(resource, user)`：资源为 null 或 `ownerId !== user.id` 时抛 `NOT_FOUND`；`@AdminAccess('reason')` 用于管理员跨用户读取，经拦截器写审计。`UserAdminService.disableUser/enableUser`：事务中更新状态并删除全部会话，写 `AuditLog`；校验非自身、不是最后一个 ACTIVE 管理员。CLI `apps/api/src/cli/create-admin.ts`（`pnpm --filter api admin:create --email --password`）。
  - 涉及文件：`apps/api/src/auth/{roles.guard.ts,ownership.ts}`、`users/user-admin.service.ts`、`cli/create-admin.ts`（新增）。
  - 接口与数据变化：无新公开接口。
  - 验证方式：`ownership.spec.ts`、`roles.int-spec.ts`、`user-admin.int-spec.ts`。
  - 完成证据：TASK-006 完成；`ownership.spec.ts` 4/4、`roles.int-spec.ts` 6/6、`user-admin.int-spec.ts` 4/4。与设计的差异：`assertOwned` 的管理员越权需显式传 `adminOverride: true`；停用账户事务使用 Serializable 隔离级别；CLI 对已存在邮箱默认拒绝，`--promote-existing` 时追加 ADMIN、重置密码并撤销全部会话；CLI 用法为 `pnpm --filter @agent-studio/api admin:create --email … --password …`。
- [x] DES-006 审计日志模块（关联 REQ-007）
  - 实现方案：`AuditModule`（全局）导出 `AuditService.record({actorId, action, resourceType, resourceId, metadata})`，自动带当前 requestId；metadata 写入前复用日志脱敏规则；支持传入 Prisma 事务客户端，保证与业务写入同事务。action 命名 `<领域>.<动作>`，如 `user.disable`、`user.password_reset`。
  - 涉及文件：`apps/api/src/audit/{audit.module.ts,audit.service.ts}`、`common/redact.ts`（从 logger 抽出，新增）。
  - 接口与数据变化：无公开接口（查询界面见 18）。
  - 验证方式：`audit.int-spec.ts`（事务回滚时审计也回滚；metadata 脱敏）。
  - 完成证据：TASK-002 完成；`audit.int-spec.ts` 2/2、`redact.spec.ts` 通过，修改密码用例验证审计记录了请求的 X-Request-Id。requestId 通过 `common/request-context.ts`（AsyncLocalStorage 保存请求对象）获取。
- [x] DES-007 前端认证与个人中心（关联 REQ-002.03、REQ-004.04、REQ-005.03）
  - 实现方案：`useSession()`（TanStack Query 缓存 `/users/me`，401 视为未登录）；`RequireAuth`、`RequireRole` 路由包装；页面 `/login`、`/register`、`/forgot-password`、`/reset-password`、`/account/profile`（antd Form + RHF + Zod，schema 复用 contracts）；提交按钮 `loading` 防重复提交；页头用户菜单（头像、昵称、退出）。`returnTo` 校验：必须以 `/` 开头且不以 `//` 开头。
  - 涉及文件：`apps/web/src/features/auth/*`、`src/pages/{Login,Register,ForgotPassword,ResetPassword,Profile}.tsx`、`src/router.tsx`（修改）、`src/layouts/AppLayout.tsx`（修改）。
  - 接口与数据变化：无。
  - 验证方式：Playwright `e2e/auth.spec.ts`（注册→工作台、退出、未登录重定向、恶意 returnTo、修改昵称、普通用户访问 /admin）。
  - 完成证据：TASK-008 完成；web 单测 22/22，`e2e/auth.spec.ts` 8/8、`e2e/shell.spec.ts` 4/4。与设计的差异：表单字段组件为 `features/auth/form.tsx`（RHF Controller + antd Form.Item），邮箱框用 text + `inputMode="email"` 避免浏览器原生校验拦截；全局关闭 antd 按钮汉字间自动空格；退出登录成功后整页跳转首页（避免 React Router 7 下登录守卫抢先重定向），失败时提示；重置密码页读取令牌后从地址栏移除，成功后清空会话缓存；Playwright globalSetup 迁移并清空测试库、清空测试 Redis。

## 待确认项

1. **PRD 之外的依赖**：@node-rs/argon2（原计划 argon2，因本机无法编译而替换，同为 argon2id）、nodemailer（SMTP 发信）、file-type（按魔数校验上传类型）、multer（Nest 默认上传方案）。
2. **会话方案**：选择服务端会话 + CSRF 双提交 Cookie；如需支持移动端或第三方客户端，需另加 Token 方案。
3. 默认角色、限流阈值、邮件服务商：同 requirements.md 待确认项。
