# 27 第三方登录与收藏（P1） — 任务

前置目录：[02](../02-auth-account/task.md)、[03](../03-credits/task.md)、[06](../06-developer-center/task.md)、[12](../12-market-matching/task.md)。

- [ ] TASK-001 OAuth/OIDC 登录流程
  - 关联：REQ-001；DES-001
  - 前置依赖：[02 TASK-004](../02-auth-account/task.md)
  - 验证：`oauth.int-spec.ts`。
- [ ] TASK-002 身份绑定与解绑
  - 关联：REQ-002；DES-002
  - 前置依赖：TASK-001；[03 TASK-005](../03-credits/task.md)
  - 验证：`identities.int-spec.ts`。
- [ ] TASK-003 登录页与设置页
  - 关联：REQ-003；DES-003
  - 前置依赖：TASK-002
  - 验证：`e2e/social-login.spec.ts`。
- [ ] TASK-004 收藏（P1）
  - 关联：REQ-004；DES-004
  - 前置依赖：[12 TASK-003](../12-market-matching/task.md)
  - 验证：`favorites.int-spec.ts`、`e2e/favorites.spec.ts`。
