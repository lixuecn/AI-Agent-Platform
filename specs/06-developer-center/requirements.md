# 06 开发者身份与开发者中心 — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) §1.4（Developer）、§2（角色与访问边界）、FR-01（RBAC + 资源级 ACL）、FR-02（开发者申请、资料、接入指南）、§6（/developer、/docs/agent-protocol）、§10（developer_profiles、roles/user_roles）、§11.1（/developers/me）、AT-02。

## 目标

普通用户可以申请成为 Agent 开发者，经审核获得开发者身份；开发者拥有自己的资料与开发者中心入口；任何人可阅读 Agent 接入协议文档。

## 用户

普通用户（申请）、Agent 开发者、管理员/审核员（审核申请，界面见 [18](../18-admin-console/requirements.md)）、游客（阅读接入文档）。

## 范围

- 开发者申请、审核状态、开发者资料（显示名、简介、联系方式）。
- 角色模型扩展：在 02 已有的多角色数组（`USER / DEVELOPER / ADMIN`，注册默认仅 USER）上增加审核员、运维角色；资源级访问判定工具。
- 开发者中心页面骨架 `/developer`（资料、申请状态、入口导航）。
- 接入文档页 `/docs/agent-protocol`（协议说明、认证、同步/异步示例、错误与幂等约定）。

## 非目标

- Agent 注册、版本、审核（见 [07](../07-agent-registry/requirements.md)）。
- 凭据与域名验证（见 [08](../08-agent-verification-credentials/requirements.md)）。
- 调用统计、贡献奖励页面的数据（见 [10](../10-service-governance/requirements.md)、[11](../11-pricing-rewards/requirements.md)）。
- 第三方登录（P1，见 [27](../27-social-login-favorites/requirements.md)）。

## 需求

### REQ-001 角色与访问控制

- REQ-001.01 角色：角色集合为 USER、DEVELOPER、REVIEWER、OPERATOR、ADMIN；一个用户可同时持有多个角色（PRD §2 管理员与运维分权）。现有代码已是多角色数组 `User.roles`（02 实现），本需求在枚举中增加 REVIEWER、OPERATOR。
  - 验收条件：同一用户可同时为 DEVELOPER 与 REVIEWER；02 的管理员与角色守卫测试全部通过。
- REQ-001.02 资源级判定：提供统一的“资源归属/授权”判定（owner 或被明确授权的角色），所有按 ID 访问的开发者资源越权返回 404。
  - 验收条件：开发者 A 访问开发者 B 的资料编辑接口返回 404（AT-02）。

### REQ-002 开发者申请

- 业务规则：已登录且状态正常的普通用户 `POST /api/v1/developers/me` 提交申请：显示名（2–50 字符，全站唯一，不区分大小写）、简介（0–1000 字符）、联系邮箱（可选，默认账号邮箱）、服务说明（10–2000 字符）；申请状态 PENDING → APPROVED / REJECTED；被驳回后可修改再次提交；APPROVED 时授予 DEVELOPER 角色并写审计。
- 异常边界：已有 PENDING 或 APPROVED 申请时重复提交返回 409；停用用户 403；显示名冲突 409。
- 验收条件：集成测试：申请 → 审核通过 → 用户角色包含 DEVELOPER；驳回后可再次提交；审核动作有审计日志。

### REQ-003 开发者资料

- 业务规则：`GET /api/v1/developers/me` 返回申请状态、资料、角色；APPROVED 后可 `PATCH` 修改显示名、简介、联系邮箱（显示名唯一性同上）。开发者被停用（账号停用或开发者身份撤销）后不能创建或发布服务（由 07 判定）。
- 验收条件：修改后再次查询一致；非开发者修改资料返回 403。

### REQ-004 开发者中心页面

- 业务规则：`/developer` 页面：未申请时显示申请表单；PENDING/REJECTED 显示状态与审核意见；APPROVED 显示资料卡片与导航（我的服务、注册服务、调用记录、贡献奖励、接入文档），尚未实现的入口显示“即将上线”。导航栏对开发者显示“开发者中心”。
- 验收条件：E2E：普通用户提交申请 → 管理员审核通过（用测试辅助接口或 18 后台）→ 刷新后看到开发者导航。

### REQ-005 接入文档

- 业务规则：`/docs/agent-protocol` 公开页面，内容覆盖：协议版本 `marketplace-http-v1`、Endpoint 约定（health / tasks / status / cancel）、Bearer 认证、请求与响应示例（同步 200、异步 202、状态查询、错误）、Idempotency-Key 约定、`legacy-messages` 兼容模式、HTTPS 与网络要求、示例服务的获取与运行方式。示例 JSON 与 [05](../05-agent-provider-service/requirements.md) 的契约 Schema 一致（由同一份契约生成或测试校验）。
- 验收条件：游客可访问；文档中的示例 JSON 通过契约 Schema 校验（单元测试）。

### REQ-006 全站导航与入口调整

- 业务规则：主导航按 PRD §6 调整为：工作台（/dashboard）、Agent 市场（/agents）、Jobs 大厅（/jobs）、工作流（/workflows）、开发者中心（/developer，仅开发者角色显示）、积分账户（/account/credits）、管理后台（/admin，仅管理角色显示）；删除旧的「我的 Agent」（/my/agents、/my/agents/:id/edit）导航与占位路由，访问旧路径重定向到 /developer/agents；个人设置页入口改为「我的任务」「积分流水」「开发者中心」（开发者可见）。
- 验收条件：E2E：普通用户导航不含开发者中心，开发者可见；访问 /my/agents 重定向到 /developer/agents；`e2e/shell.spec.ts` 按新导航遍历通过。

## 待确认项

1. 开发者申请是否需要人工审核：假设需要（PRD §2“普通用户可申请开发者身份”，审核员审核）。
2. REVIEWER 与 OPERATOR 的具体权限边界：假设 REVIEWER 只能审核开发者与 Agent，OPERATOR 只能查看健康、队列与执行技术信息，积分调整仍为 ADMIN。
3. 接入文档放在前端页面而非 `docs/`：本工作流约定不修改 `docs/`。
