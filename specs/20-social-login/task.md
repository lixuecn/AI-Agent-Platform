# 20 第三方登录（P1） — 任务

前置目录：[02](../02-auth-account/task.md)、[03](../03-credits/task.md)。

- [ ] TASK-001 身份与 OAuth state 数据模型
  - 关联：REQ-001、REQ-002；DES-001
  - 前置依赖：[02 TASK-001](../02-auth-account/task.md)
  - 验证：`identity-constraints.int-spec.ts`。
- [ ] TASK-002 OAuth 登录、绑定、解绑、设置密码
  - 关联：REQ-001、REQ-002；DES-002
  - 前置依赖：TASK-001
  - 验证：`oauth.int-spec.ts`。
- [ ] TASK-003 前端第三方登录与账号绑定
  - 关联：REQ-001、REQ-002；DES-003
  - 前置依赖：TASK-002
  - 验证：`e2e/social-login.spec.ts`。
