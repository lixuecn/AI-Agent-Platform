# 20 第三方登录（P1） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 认证：邮箱登录优先，第三方登录 P1；会话可撤销、登录限流（来源：PRD §1.3、FR-01、§10）。
- 可复用模块：02 的 `SessionService`、`AuthService.register`（创建用户 + 03 开户）、`RateLimiter`、`AuditService`、找回密码令牌流程、`returnTo` 校验（[02 design](../02-auth-account/design.md)）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 数据模型（关联 REQ-001、REQ-002）
  - 实现方案：`UserIdentity`：id、userId、provider、providerUserId、email?、createdAt；唯一 (provider, providerUserId)、唯一 (userId, provider)。`OAuthState`：state（主键，随机 32 字节）、codeVerifier、provider、mode（LOGIN/LINK）、userId?、returnTo、expiresAt。`User.passwordHash` 改为可空。
  - 涉及文件：`packages/database/prisma/schema.prisma`（修改）、迁移。
  - 接口与数据变化：新增 2 张表；`users.password_hash` 可空（02 登录逻辑对空哈希返回 INVALID_CREDENTIALS）。
  - 验证方式：`identity-constraints.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 OAuth 流程（关联 REQ-001、REQ-002）
  - 实现方案：`arctic` 库提供 GitHub/Google 授权码 + PKCE 客户端；`GET /auth/oauth/:provider/start?mode&returnTo` 生成 state 与 verifier 写库后 302；`GET /auth/oauth/:provider/callback`：原子删除并读取 state（`DELETE ... RETURNING`，过期拒绝）→ 换令牌 → 获取用户信息（GitHub 需额外取已验证主邮箱）→ 按 REQ-001 分支处理；LINK 模式要求当前会话用户与 state.userId 一致。`DELETE /users/me/identities/:provider` 检查剩余登录方式。供应商配置来自环境变量，未配置的不显示。`GET /auth/providers` 返回可用供应商列表。测试用 `MockOAuthProvider`（本地 HTTP 服务）。
  - 涉及文件：`apps/api/src/auth/oauth/{oauth.controller.ts,oauth.service.ts,providers.ts,mock-provider.ts}`（新增）、`apps/api/src/auth/auth.service.ts`（修改：无密码注册）、`apps/api/src/users/users.controller.ts`（修改：解绑、设置密码）。
  - 接口与数据变化：`GET /auth/providers`、`GET /auth/oauth/:provider/start`、`GET /auth/oauth/:provider/callback`、`DELETE /users/me/identities/:provider`、`POST /users/me/password/setup`；环境变量 `OAUTH_GITHUB_CLIENT_ID/SECRET`、`OAUTH_GOOGLE_CLIENT_ID/SECRET`。
  - 验证方式：`oauth.int-spec.ts`（三种分支、伪造与重放 state、停用账号、绑定冲突、解绑限制）。
  - 完成证据：待开发
- [ ] DES-003 前端（关联 REQ-001、REQ-002）
  - 实现方案：登录/注册页第三方按钮（来自 `/auth/providers`）；回调错误码映射中文提示；个人设置“账号绑定”卡片（绑定/解绑、无密码时“设置密码”）。
  - 涉及文件：`apps/web/src/features/auth/*`（修改）、`src/pages/{Login,Register,Profile}.tsx`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/social-login.spec.ts`（使用模拟供应商）。
  - 完成证据：待开发

## 待确认项

1. **PRD 之外的依赖**：arctic（轻量 OAuth 2.0 客户端，内置 PKCE 与主流供应商）。
2. 供应商选择：同 requirements.md。
