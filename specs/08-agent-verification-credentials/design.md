# 08 服务归属验证与凭据管理 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 加密：Node `node:crypto` AES-256-GCM；配置校验在 `apps/api/src/config/env.ts`（Zod）（来源：现有代码）。
- 脱敏：`packages/contracts/src/redact.ts` 的 `redactObject`（04 迁入）（来源：04 实现）。
- 出站：HTTP 挑战文件获取复用 [09](../09-agent-gateway/design.md) 的 `SafeHttpClient`（受控出站）。
- 表：`agent_credentials(id, developer_id, secret_ref, auth_type, status, rotated_at)`（来源：PRD §10）。
- 测试命令：`pnpm test`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 归属验证（关联 REQ-001）
  - 实现方案：`HostVerification(id, developerId, host, method DNS/HTTP, tokenHash, challengeValue, status PENDING/VERIFIED/EXPIRED, expiresAt, verifiedAt?, evidence Json)`，唯一 `(developerId, host, status=VERIFIED)` 最新一条有效；`VerificationService.createChallenge`、`check`：DNS 通过可注入 `Resolver`（`node:dns/promises` 的 `resolveTxt`），HTTP 通过 09 的 `SafeHttpClient.get`（禁止重定向、私网、响应 ≤ 4 KB）；`isHostVerified(developerId, host)` 供 07 前置条件使用。
  - 涉及文件：`apps/api/src/verification/*`（新增）、schema 与迁移。
  - 接口与数据变化：`POST /developer/agents/:id/verify`。
  - 验证方式：`verification.int-spec.ts`（桩 Resolver 与桩 HTTP）。
  - 完成证据：待开发
- [ ] DES-002 凭据加密存储（关联 REQ-002、REQ-003）
  - 实现方案：`AgentCredential(id=credentialRef, developerId, agentId, authType, status ACTIVE/REVOKED, currentVersion)`、`AgentCredentialVersion(credentialId, version, ciphertext, iv, authTag, wrappedDataKey, keyVersion, maskedTail, createdAt)`；`CredentialsCrypto`（信封加密，主密钥 32 字节 base64，`keyVersion` 支持未来轮换）；`CredentialsService.put/revoke/resolveForInvocation`；`resolveForInvocation` 只在 `packages/agent-gateway` 内调用（通过 Nest provider 注入 Worker）。
  - 涉及文件：`packages/database/src/repositories/credentials.ts`、`apps/api/src/credentials/*`、`apps/worker` 注入（新增/修改）、`env.ts`（新增 `CREDENTIALS_MASTER_KEY`）、`.env.example`、`turbo.json`（globalEnv）。
  - 接口与数据变化：`POST/DELETE /developer/agents/:id/credentials`。
  - 验证方式：`credentials.int-spec.ts`（无明文扫描、替换、撤销、主密钥缺失）。
  - 完成证据：待开发
- [ ] DES-003 隔离与页面（关联 REQ-004、REQ-005）
  - 实现方案：注册与凭据 DTO 使用 `.strict()` 拒绝未知字段；网关请求构造只从 `resolveForInvocation` 取 Token，不读取用户上下文；服务配置页新增“归属验证”“服务凭据”分区（Password 输入框、掩码显示）。
  - 涉及文件：`apps/web/src/pages/developer/agents/settings/*`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/developer-verify.spec.ts`；32 的请求快照测试。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
