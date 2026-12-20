# 27 第三方登录与收藏（P1） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD、现有代码与前序目录设计。

- 认证与会话：02 服务端会话、限流、审计、CSRF（来源：`apps/api/src/auth/*`，02 实现）。
- 开户：03 注册开户接入（来源：03 实现）。
- 配置校验：`apps/api/src/config/env.ts` Zod 环境变量（来源：01 实现）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。
- 匹配：12 `MatchingService`（硬过滤 + 加权评分）（来源：12 设计）。
- 指标与负载：10 `agent_metrics` 与并发租约（来源：10 设计）；熔断排除：21（来源：21 设计）。
- 数据库：PostgreSQL + Prisma（来源：`packages/database`）；向量能力 pgvector 为 P2 新依赖（来源：PRD FR-08 P2）。

## 设计项

- [ ] DES-001 OAuth 流程（关联 REQ-001）
  - 实现方案：`OAuthService`（openid-client，提供方配置 `OAUTH_<PROVIDER>_CLIENT_ID/SECRET`）；state 存 Redis（TTL 10 分钟，一次性删除）；GitHub 走 OAuth2 + 用户 API，Google 走 OIDC。
  - 涉及文件：`apps/api/src/auth/oauth/*`（新增）、`env.ts`（修改）、`.env.example`（占位，无真实值）。
  - 接口与数据变化：`GET /auth/oauth/:provider/start|callback`。
  - 验证方式：`oauth.int-spec.ts`（本地模拟 OIDC 提供方）。
  - 完成证据：待开发
- [ ] DES-002 身份绑定（关联 REQ-002）
  - 实现方案：`UserIdentity(id, userId, provider, subject, email, createdAt)`，唯一 (provider, subject)；`users.passwordHash` 允许为空；绑定/解绑接口要求近期认证。
  - 涉及文件：schema、`apps/api/src/auth/identities.*`（新增）。
  - 接口与数据变化：`GET/POST/DELETE /users/me/identities`。
  - 验证方式：`identities.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 页面（关联 REQ-003）
  - 实现方案：登录/注册页按钮（读取 `GET /auth/oauth/providers`）；个人设置绑定区块。
  - 涉及文件：`apps/web/src/features/auth/*`、`apps/web/src/pages/account/profile/*`（修改）。
  - 接口与数据变化：`GET /auth/oauth/providers`。
  - 验证方式：`e2e/social-login.spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 收藏（关联 REQ-004）
  - 实现方案：`Favorite(userId, agentId, createdAt)` 主键 (userId, agentId)；匹配候选输出 `favorited` 标记，tie-break 前置收藏。
  - 涉及文件：schema、`apps/api/src/market/favorites.*`（新增）、`apps/web/src/features/market/*`（修改）。
  - 接口与数据变化：收藏三个接口。
  - 验证方式：`favorites.int-spec.ts`、`e2e/favorites.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
