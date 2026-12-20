# 02 用户认证与个人中心 — 任务

前置目录：[01-project-skeleton](../01-project-skeleton/task.md)（TASK-004、TASK-006、TASK-007、TASK-008 完成）。

- [x] TASK-001 用户、会话、重置令牌、审计日志数据模型
  - 关联：REQ-001、REQ-002、REQ-003、REQ-006、REQ-007；DES-001
  - 工作：更新 Prisma schema 并生成迁移。
  - 涉及文件：`packages/database/prisma/schema.prisma`、迁移目录
  - 前置依赖：[01 TASK-003](../01-project-skeleton/task.md)
  - 验证：迁移集成测试通过；email、tokenHash 唯一约束生效。
  - 完成记录（2026-12-19）：`schema.prisma` 新增 User/Session/PasswordResetToken/AuditLog 及 Role、UserStatus 枚举；迁移 `20261219100815_auth_account`。database 测试 9/9（新表存在、email 与 tokenHash 唯一、默认角色与状态、删除用户级联会话与令牌）。
- [x] TASK-002 审计日志模块与脱敏工具
  - 关联：REQ-007；DES-006
  - 前置依赖：TASK-001
  - 验证：`audit.int-spec.ts`。
  - 完成记录：`apps/api/src/audit/*`、`common/redact.ts`（logger 复用）、`common/request-context.ts`（AsyncLocalStorage 保存 req，读取时取 pino 分配的 requestId）。`audit.int-spec.ts` 2/2（metadata 脱敏、事务回滚时审计一并回滚），`redact.spec.ts` 通过；修改密码用例断言审计记录了 X-Request-Id。
- [x] TASK-003 密码哈希、限流器、邮件服务
  - 关联：REQ-001、REQ-002.01、REQ-003；DES-003
  - 前置依赖：TASK-001
  - 验证：`rate-limiter.spec.ts`；邮件测试传输单测。
  - 完成记录：`auth/password.service.ts`（@node-rs/argon2，默认 argon2id，不存在邮箱用假哈希校验）、`common/rate-limiter.ts`（INCR + EXPIRE NX，键内标识 sha256）、`mail/*`（log/smtp 传输，生产环境禁止 log）。`rate-limiter.int-spec.ts` 3/3、`mail.spec.ts` 3/3、`env.spec.ts` 新增邮件与代理配置用例通过。
- [x] TASK-004 注册、登录、退出、会话守卫、CSRF
  - 关联：REQ-001、REQ-002；DES-002
  - 子任务：
    - [x] TASK-004.01 SessionService 与 SessionGuard（含滑动续期、`@Public`）
    - [x] TASK-004.02 注册/登录/退出接口（含限流、统一错误信息）
    - [x] TASK-004.03 CsrfGuard 与前端 api-client 带 CSRF 头
  - 前置依赖：TASK-003
  - 验证：`auth.int-spec.ts`、`csrf.int-spec.ts`、`rate-limit.int-spec.ts`。
  - 完成记录：`auth/{auth.module,auth.controller,auth.service,session.service,session.guard,csrf.guard,cookies,decorators}.ts`；web `lib/api-client.ts` 写请求自动带 `X-CSRF-Token`。`auth.int-spec.ts` 19/19（argon2id 哈希、重复邮箱大小写 409、校验 400、注册 IP 限流、登录成功/错误密码与未注册邮箱响应一致/停用 403/第 6 次 429、退出后旧 sid 401、未登录 204、过期会话、滑动续期、只存 token 哈希）；`csrf.int-spec.ts` 6/6；`auth-hardening.int-spec.ts`（并发错误登录最多 5 次校验、校验后密码变更不发会话、伪造 X-Forwarded-For 不能绕过限流、健康检查不解析会话）。
- [x] TASK-005 找回、重置、修改密码
  - 关联：REQ-003；DES-003
  - 前置依赖：TASK-002、TASK-004
  - 验证：`password-reset.int-spec.ts`（令牌一次性、会话撤销）。
  - 完成记录：`AuthService.forgotPassword/resetPassword/changePassword`、`UsersController PUT /users/me/password`。`password-reset.int-spec.ts` 8/8（邮件含一次性链接且库中只存哈希、未注册邮箱响应相同不发信、每小时最多 3 封、重置后旧会话失效且令牌二次使用 400、过期令牌 400、修改密码保留当前会话撤销其他会话并写审计）。
- [x] TASK-006 角色守卫、归属校验、账户停用服务、管理员 CLI
  - 关联：REQ-005.01、REQ-005.02、REQ-006；DES-005
  - 前置依赖：TASK-002、TASK-004
  - 验证：`ownership.spec.ts`、`roles.int-spec.ts`、`user-admin.int-spec.ts`。
  - 完成记录：`auth/{roles.guard,ownership,admin-access}.ts`、`users/user-admin.service.ts`、`cli/create-admin.ts`（`pnpm --filter @agent-studio/api admin:create --email … --password …`）、`dev/dev.controller.ts` 的 ADMIN 测试接口。`ownership.spec.ts` 4/4、`roles.int-spec.ts` 6/6（普通用户 403、未登录 401、CLI 创建的管理员 200、已存在邮箱默认拒绝提权、`--promote-existing` 重置密码并撤销会话、注册无法获得 ADMIN）、`user-admin.int-spec.ts` 4/4（停用后会话 401、登录 403、审计；不能停用自己；不能停用最后一个管理员）。CLI 实际运行验证：缺参数打印用法、带/不带 `--` 均能解析、校验失败输出中文原因且不写库。
- [x] TASK-007 个人资料与头像接口
  - 关联：REQ-004.01–REQ-004.03；DES-004
  - 前置依赖：TASK-004；[01 TASK-006](../01-project-skeleton/task.md)
  - 验证：`users.int-spec.ts`。
  - 完成记录：`users/{users.module,users.controller,users.service,user-summary}.ts`、`storage/storage.module.ts`、contracts `auth.ts`。`users.int-spec.ts` 6/6（字段白名单、修改昵称、PNG 上传并公开读取、伪装成 PNG 的文本 400 INVALID_FILE、超过 2 MB 400、无头像 404）；存储故障上传返回 503 STORAGE_UNAVAILABLE。
- [x] TASK-008 前端认证页面、路由守卫、个人设置页
  - 关联：REQ-002.03、REQ-004.04、REQ-005.03；DES-007
  - 前置依赖：TASK-004、TASK-005、TASK-007（接口契约确定后可与后端并行开发）
  - 验证：`e2e/auth.spec.ts`。
  - 完成记录：`apps/web/src/features/auth/*`、`pages/auth/{Login,Register,ForgotPassword,ResetPassword,AuthCard}.tsx`、`pages/Profile.tsx`、`router.tsx`、`navigation.ts`、`layouts/AppLayout.tsx`、`main.tsx`。web 单测 22/22（含 returnTo 安全校验、CSRF 头）；`e2e/auth.spec.ts` 8/8（注册进工作台与退出、字段错误提示、未登录 /jobs 重定向后回跳、恶意 returnTo 回 /dashboard、错误密码统一提示、修改昵称后页头更新、普通用户 /admin 无权限且导航隐藏、重置页移除地址栏令牌并提示无效令牌）；`e2e/shell.spec.ts` 改为登录后遍历导航，4/4。

## Codex CR 处理记录（2026-12-19）

12 条意见经核实全部成立并已修复：管理员 CLI 默认拒绝提权已存在账号（`--promote-existing` 时重置密码并撤销会话）；生产环境禁止 log 邮件传输并校验 SMTP 配置；日志脱敏 Referer、重置页读取后移除地址栏令牌；测试 Redis 隔离按主机/端口/库号规范化比较（API、Worker、E2E 共用）；创建会话时锁用户行并复核密码哈希与状态；默认不信任代理头（`TRUST_PROXY`）；登录先原子预占尝试次数；健康检查跳过会话解析；重置成功后清空前端会话缓存；退出失败时提示而不跳转；头像存储故障返回 503；Worker 测试前先构建。无不修复项。

## 需求变更记录（2026-12-19：默认角色）

- 原因：PRD §2 规定普通用户需申请开发者身份，原实现注册即授予 USER + DEVELOPER，不满足 REQ-001.01。按用户要求在 02 内直接修正（TASK-001、TASK-004、TASK-006 的相关部分重新验证后保持勾选）。
- 改动：`schema.prisma` 中 `User.roles` 默认 `[USER]`；新增迁移 `20261219140000_roles_default_user`（修改列默认值，存量用户移除 DEVELOPER，幂等）；`auth.service.ts` 注册只写 USER；`cli/create-admin.ts` 创建 USER + ADMIN；更新 `roles.int-spec.ts`、`auth.int-spec.ts`、`migrate.int-spec.ts`、`e2e/auth.spec.ts`，新增存量清理与重复执行测试。本地开发库迁移后含 DEVELOPER 的用户由 2 个变为 0 个，迁移后 `prisma migrate diff` 为空。
- 测试：`pnpm typecheck` 12/12、`pnpm lint` 12/12、`pnpm test` 全部通过（api 125、database 51、tools 93、web 24、contracts 6、worker 4、agent-runtime 11 + 8 跳过（未配置 S3））、`pnpm test:e2e` 15/15。
- Codex 审查：第 1 轮 1 条意见（迁移无法阻止旧版本实例或回滚后重新授予 DEVELOPER）。核实：补充存量清理测试的建议成立并已修复；跨版本写入窗口在项目从未部署、本地单实例的前提下不成立，不加临时约束，上线前检查交由 [19](../19-deployment-delivery/requirements.md) REQ-005.03。第 2 轮通过，无阻塞问题。

## 开发方式说明

本目录由 Claude 按依赖顺序串行开发，未使用多 agent worktree 并行：仓库尚无任何提交，无法创建 worktree。
