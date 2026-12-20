# 08 服务归属验证与凭据管理 — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) FR-04（验证挑战、三类凭据隔离、加密保存、掩码、轮换 P1）、§8.1（Bearer 认证、凭据不入 URL）、§10（agent_credentials）、§11.1（/developer/agents/:id/verify、/developer/agents/:id/credentials）、§12.1（恶意 Endpoint/归属冒充、凭据泄露）、AT-06、AT-28（凭据部分）。

## 目标

开发者证明对服务域名的控制权；平台安全保存调用外部 Agent 所需的服务访问凭据（Agent Service Token），只在网关调用时解密使用，任何界面、日志、队列载荷与响应中都不出现明文。

## 用户

Agent 开发者；平台网关（读取凭据）；审核员（查看验证结果）。

## 范围

- 域名归属验证：生成挑战、DNS TXT 或受控挑战文件两种方式、验证与过期、地址变更后重新验证。
- 凭据：写入/替换、加密存储（信封加密）、末尾掩码展示、版本引用凭据 ID、网关解密接口、撤销。
- 三类凭据隔离：用户 Access Token、Agent Service Token、服务方 Model API Key（后者不进入平台）。

## 非目标

- 凭据轮换提醒、过期策略、HMAC 签名认证（P1，见 [26](../26-analytics-admin-ops/requirements.md) 与 [20](../20-agent-webhooks/requirements.md)）。
- 接口健康与契约测试（见 [09](../09-agent-gateway/requirements.md)）。
- 外部密钥管理系统接入（见待确认项）。

## 需求

### REQ-001 域名归属验证

- REQ-001.01 生成挑战：`POST /api/v1/developer/agents/:id/verify {method:"dns"|"http"}` 为草稿中 executeUrl 的主机生成随机令牌（≥ 32 字节熵），有效期 72 小时；返回需要配置的内容：DNS `TXT _agent-marketplace-challenge.<host>` 值，或 `https://<host>/.well-known/agent-marketplace-challenge.txt` 文件内容。
- REQ-001.02 执行验证：同一接口 `{action:"check"}` 触发检查：DNS 方式查询 TXT 记录；HTTP 方式经 [09 的受控出站](../09-agent-gateway/requirements.md)（禁止私网、禁止重定向）获取文件；内容一致 → 主机验证通过，记录验证时间、方式与证据摘要。验证结果绑定到“开发者 + 主机”，同一开发者的其他 Agent 共用该主机时可复用（有效期 180 天）。
- REQ-001.03 变更后失效：草稿 executeUrl/healthUrl 主机变更时，相关验证不再适用，Agent 回到需验证状态（07 REQ-004）。
- 异常边界：挑战过期返回 410；内容不匹配返回 422 且不泄露期望值以外的信息；同一主机已被其他开发者验证时，新开发者也可独立验证（不同开发者互不复用），审核时提示存在多方声明。
- 验收条件：集成测试（DNS 解析与 HTTP 获取使用可注入桩）：正确内容验证通过；错误内容 422；过期 410；更换主机后验证状态失效；http 方式遇到重定向或私网地址直接失败。

### REQ-002 凭据写入与存储

- 业务规则：`POST /api/v1/developer/agents/:id/credentials {authType:"bearer", secret}`：secret 长度 16–4096；使用信封加密（每条凭据随机数据密钥 AES-256-GCM 加密，数据密钥由主密钥 `CREDENTIALS_MASTER_KEY` 加密）存储；表中只保存密文、算法版本、末尾 4 位掩码、创建与更新时间；返回 `{credentialRef, maskedTail}`，永不返回明文；替换凭据生成新的凭据版本，`credentialRef` 稳定（版本引用凭据 ID 而非明文，PRD FR-04）。
- 异常边界：主密钥未配置时 API 启动失败（生产）或凭据接口返回 503（开发）；非 owner 404。
- 验收条件：集成测试：数据库中无明文（扫描所有列）；响应、审计日志、应用日志中无明文；替换后旧密文不可再被解密使用。

### REQ-003 凭据使用与撤销

- 业务规则：只有网关通过 `CredentialsService.resolveForInvocation(credentialRef, agentVersionId)` 在调用瞬间解密，返回值不进入日志、事件、队列载荷或数据库其他表；撤销 `DELETE .../credentials` 后引用该凭据的版本不可执行（07 可执行判定返回 `CREDENTIAL_REVOKED`）。
- 验收条件：撤销后调用被拒绝；队列载荷快照测试中不含凭据字段。

### REQ-004 凭据隔离

- 业务规则：平台从不收集服务方的 Model API Key（注册表单与接口无此字段）；用户会话 Token 不发送给外部 Agent；Agent Service Token 不发送给用户端（PRD FR-04、§8.3）。
- 验收条件：网关请求快照测试中不含用户 Cookie/会话；注册接口拒绝未知字段。

### REQ-005 页面

- 业务规则：服务配置页增加“归属验证”（选择方式、显示配置内容与复制按钮、检查按钮、结果）与“服务凭据”（输入框只写不回显、显示掩码与更新时间、替换、撤销）。
- 验收条件：E2E：生成挑战 → 使用测试桩完成验证 → 写入凭据后只显示掩码。

## 待确认项

1. 密钥管理：PRD 建议 Secret Manager 或加密保存；假设 P0 使用环境变量主密钥的信封加密，保留接入外部 KMS 的接口。
2. 验证复用有效期（180 天）与挑战有效期（72 小时）为假设值。
3. 同一主机被多个开发者声明的处理：假设允许并在审核时提示。
