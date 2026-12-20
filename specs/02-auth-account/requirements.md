# 02 用户认证与个人中心 — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) FR-01（邮箱注册、登录、登出、找回密码、个人资料、停用账号、RBAC + 资源级 ACL）、§2（用户角色）、§11.1（/auth/*、/users/me）、§12.1（身份认证）。

## 目标

提供邮箱账户体系、会话管理、角色与对象级权限基础设施和个人中心，作为所有需要登录的功能的前提。

## 用户

游客、普通用户、Agent 开发者、管理员（PRD §2）。

## 范围

- 邮箱注册、登录、退出、找回/重置密码、修改密码。
- 会话（可撤销）、CSRF 防护、登录限流。
- 角色（USER、DEVELOPER、ADMIN，多角色数组）与路由/接口守卫、对象归属校验工具；REVIEWER、OPERATOR 与开发者申请由 [06](../06-developer-center/requirements.md) 增加。
- 个人资料（昵称、头像）查看与修改；个人中心展示角色。
- 账户停用的执行逻辑（停用后不能登录、已有会话失效）。
- 审计日志模块（供本目录及后续目录记录关键操作）。

## 非目标

- 第三方登录（P1，见 [27-social-login-favorites](../27-social-login-favorites/requirements.md)）。
- 管理员操作停用账号的后台界面与接口（见 [18-admin-console](../18-admin-console/requirements.md)，本目录只提供服务方法）。
- 可用积分展示（由 [03-credits](../03-credits/requirements.md) 接入个人中心）。
- “我的任务 / 积分流水 / 开发者中心”页面本身（分别由 [13](../13-job-dispatch/requirements.md)、[03](../03-credits/requirements.md)、[06](../06-developer-center/requirements.md) 提供，本目录只放入口）。
- 团队/组织账户（PRD §15 默认个人 SaaS）。

## 需求

### REQ-001 注册

- REQ-001.01 邮箱注册
  - 业务规则：邮箱格式合法、统一转小写后唯一；密码 8–128 位且同时包含字母和数字；昵称 1–32 字符，缺省取邮箱 @ 前部分。
  - 触发条件：游客提交 `POST /api/v1/auth/register`。
  - 预期结果：创建用户（角色仅 USER，状态 ACTIVE；开发者身份需申请审核获得，见 [06](../06-developer-center/requirements.md) REQ-002；管理员 CLI 创建的账号为 USER + ADMIN），密码以 argon2id 哈希存储，自动登录（下发会话 Cookie），返回 201 与用户摘要。
  - 异常边界：邮箱已存在返回 409 `EMAIL_TAKEN`；格式/强度不合格返回 400 `VALIDATION_FAILED`；同一 IP 每小时注册超过 10 次返回 429。
  - 验收条件：集成测试注册后数据库 `password_hash` 不等于明文且以 `$argon2id$` 开头；重复邮箱（大小写不同）返回 409。

### REQ-002 登录与退出

- REQ-002.01 登录
  - 业务规则：邮箱 + 密码校验通过且账户 ACTIVE 时创建会话；会话有效期 7 天，滑动续期（剩余不足 1 天且有请求时延长）。
  - 触发条件：`POST /api/v1/auth/login`。
  - 预期结果：返回 200 与用户摘要；设置 `sid`（HttpOnly、SameSite=Lax、生产环境 Secure）和 `csrf_token`（非 HttpOnly）Cookie。
  - 异常边界：邮箱不存在或密码错误统一返回 401 `INVALID_CREDENTIALS`（不泄露邮箱是否注册）；账户停用返回 403 `ACCOUNT_DISABLED`；同一邮箱或同一 IP 15 分钟内失败 5 次后返回 429，直到窗口结束。
  - 验收条件：集成测试覆盖成功、错误密码、未注册邮箱（响应相同）、停用账户、第 6 次失败返回 429。
- REQ-002.02 退出：`POST /api/v1/auth/logout` 删除当前会话并清除 Cookie；未登录调用也返回 204。验收：退出后使用旧 `sid` 访问 `/users/me` 返回 401。
- REQ-002.03 未认证访问：除公开接口外，所有接口未携带有效会话时返回 401 `UNAUTHENTICATED`；前端收到 401 跳转 `/login?returnTo=<原路径>`，登录后回跳（`returnTo` 只接受站内相对路径）。验收：E2E 未登录访问 `/jobs` 被重定向到登录页，登录后回到 `/jobs`；`returnTo=https://evil.com` 时回到 `/dashboard`。
- REQ-002.04 CSRF：对 POST/PUT/PATCH/DELETE 请求，要求请求头 `X-CSRF-Token` 与 `csrf_token` Cookie 一致，否则返回 403 `CSRF_INVALID`；登录与注册接口除外（还没有会话）。验收：集成测试缺失或不匹配时返回 403。

### REQ-003 找回与修改密码

- REQ-003.01 申请重置：`POST /api/v1/auth/password/forgot` 无论邮箱是否存在均返回 202；存在且 ACTIVE 时生成一次性令牌（有效期 30 分钟，库中只存哈希）并发送重置邮件；同一邮箱 1 小时内最多 3 封。验收：集成测试中邮件适配器（测试实现）收到包含令牌链接的邮件；不存在的邮箱不发邮件但响应相同。
- REQ-003.02 执行重置：`POST /api/v1/auth/password/reset {token, newPassword}`；令牌有效时更新密码、令牌作废、撤销该用户全部会话。异常：令牌过期、已使用或不存在返回 400 `RESET_TOKEN_INVALID`。验收：同一令牌第二次使用返回 400；重置前的会话失效。
- REQ-003.03 修改密码：已登录用户 `PUT /api/v1/users/me/password {currentPassword, newPassword}`；当前密码错误返回 400 `INVALID_CURRENT_PASSWORD`；成功后撤销除当前会话外的所有会话。验收：集成测试断言其他会话失效、当前会话仍有效。

### REQ-004 个人中心

- REQ-004.01 当前账户：`GET /api/v1/users/me` 返回 id、email、昵称、头像 URL、角色、状态、创建时间（不含密码哈希）。验收：响应字段白名单测试。
- REQ-004.02 修改资料：`PATCH /api/v1/users/me {nickname}`，规则同注册。验收：修改后再次获取一致。
- REQ-004.03 头像：`POST /api/v1/users/me/avatar`（multipart），仅接受 PNG/JPEG/WebP，≤ 2 MB，按文件头校验真实类型；未上传时显示默认头像。异常：类型或大小不符返回 400 `INVALID_FILE`。验收：上传伪装成 PNG 的文本文件被拒绝。
- REQ-004.04 个人设置页 `/account/profile`：展示资料、角色中文名，可修改昵称、头像、密码；提供功能入口（最终入口为“我的任务”“积分流水”“开发者中心”，由 [06](../06-developer-center/requirements.md) REQ-006 调整）。验收：E2E 修改昵称后页头显示新昵称。

### REQ-005 角色与权限基础

- REQ-005.01 角色守卫：接口可声明所需角色；不满足返回 403 `FORBIDDEN`。管理员账号通过命令行脚本创建，不能通过注册获得。验收：普通用户访问标注 ADMIN 的测试接口返回 403。
- REQ-005.02 对象归属校验：提供统一工具，按“资源不存在或不属于当前用户”一律返回 404 `NOT_FOUND`（不泄露资源是否存在）；管理员访问需显式声明并写审计日志。验收：单元测试覆盖属于本人、不属于本人、不存在三种情况。
- REQ-005.03 前端权限：路由守卫按登录状态和角色控制入口，无权限页面显示 Forbidden 组件；前端隐藏不能替代后端校验。验收：E2E 普通用户访问 `/admin` 显示无权限。

### REQ-006 账户停用（执行逻辑）

- 业务规则：提供 `disableUser(userId, actorId, reason)` / `enableUser`，停用时撤销该用户全部会话并写审计日志。
- 异常边界：不能停用自己；不能停用最后一个 ACTIVE 管理员。
- 验收条件：服务级集成测试：停用后该用户已有会话请求返回 401，登录返回 403。

### REQ-007 审计日志

- 业务规则：记录 actor_id、action、resource_type、resource_id、metadata（已脱敏）、request_id、created_at；只追加，不提供修改/删除接口。
- 触发条件：本目录的密码重置、修改密码、停用/启用账户；后续目录的管理操作、积分调整等。
- 验收条件：上述操作后 `audit_logs` 中存在对应记录，metadata 不含密码或令牌。

## 待确认项

1. 新注册用户默认角色：已确定按 PRD §2 只授予 USER，开发者身份经申请审核获得（2026-12-19 调整，见 task.md 变更记录）。
2. 密码强度、会话时长、限流阈值采用本文默认值，需评审。
3. 邮件服务商未定：假设开发/测试环境把邮件输出到日志（测试中可断言），生产使用 SMTP 配置。
4. PRD 未要求邮箱验证；假设 MVP 不做注册邮箱验证。
