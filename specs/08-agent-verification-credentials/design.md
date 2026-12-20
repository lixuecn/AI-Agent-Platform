# 08 服务归属验证与凭据管理 — 设计

## 技术背景

- 后端 NestJS 12（ESM，导入带 `.js`）、Prisma 7 + PostgreSQL 16、pino 日志；前端 React 19 + antd 6 + TanStack Query 5；契约 Zod 4 放在 `packages/contracts`（来源：`AGENTS.md`「技术栈」）。
- `@agent-studio/contracts`、`database`、`tools` 以 `dist` 被 api 引用，改动后需先 `pnpm turbo build --filter=...`（来源：`AGENTS.md`「目录结构」、[07 design](../07-agent-registry/design.md)）。
- 加密：Node `node:crypto` AES-256-GCM；配置校验在 `apps/api/src/config/env.ts`（Zod）（来源：现有代码）。
- 出站：HTTP 挑战文件获取复用 `packages/tools` 的 `safeHttpsGet`（固定解析 IP、私网拦截、禁止重定向、大小与超时限制）（来源：`packages/tools/src/providers/safe-download.ts`，04 实现）。
- 前置条件端口：`apps/api/src/registry/publish.ports.ts`（07 DES-003 预留）。
- 本机无 Docker；Postgres.app 与源码编译 Redis（来源：`AGENTS.md`「本机环境」）。
- 测试命令：`pnpm typecheck && pnpm lint`、`pnpm test`（串行）、`pnpm test:e2e`（来源：`AGENTS.md`「常用命令」）。

## 与原设计的差异

1. HTTP 方式使用 tools 的 `safeHttpsGet`，09 的 `SafeHttpClient` 完成后再统一（原设计写 09 的客户端，09 尚未开发）。
2. 凭据版本按主机绑定、增加修订号 `revision`（首轮 CR #2、#3）。
3. 验证按“开发者 + 主机名”判定，取代 07 的 `endpointChangedAt`（用户决定，requirements 待确认项 4）。
4. DNS/HTTP 探测通过 `OwnershipProbe` 端口注入；非生产可用 `VERIFICATION_STUB_FILE`（JSON）作测试桩，生产禁止配置。
5. `resolveForInvocation` 先在 api 的 `CredentialsService` 提供，网关（09）接入时注入 Worker；REQ-003 队列载荷快照、REQ-004 网关请求快照随 09/13 补测。

## 设计项

- [x] DES-001 归属验证（关联 REQ-001）
  - 实现方案：`HostVerification(id, developerId, agentId?, host, method DNS/HTTP, challengeValue, status PENDING/VERIFIED, expiresAt, verifiedAt?, validUntil?, evidence Json?, lastCheckedAt?, lastError?)`，CHECK：VERIFIED 必须有 verifiedAt 与 validUntil。挑战值 `agent-marketplace-verification=` + 32 字节随机数（base64url），72 小时有效；生成时以 `pg_advisory_xact_lock` 按“开发者 + 主机”串行化，并让未过期的旧挑战失效（并发生成也只剩一个有效挑战）。`check` 取最新的未过期 PENDING（与页面展示一致；只有过期挑战时 410，从未生成 409）；DNS 查 `_agent-marketplace-challenge.<host>` TXT（Resolver 超时 3 秒），HTTP 取 `https://<host>/.well-known/agent-marketplace-challenge.txt`（≤ 4 KB，5 秒）；不匹配 422 并记录 lastError；匹配后在事务内取得同一把 advisory lock，按取得锁后的时间条件更新（id、PENDING、expiresAt > 当前时间），未命中时若已被并发检查验证则幂等返回，否则 410；证据只存方式、位置与挑战值的 SHA-256。主机名统一用 contracts 的 `normalizeHostname`。`ownershipState(developerId, host)` 返回 VERIFIED/EXPIRED/NONE 供 07 前置条件使用；`otherClaims` 供审核详情提示多方声明。限流：生成 20 次/小时、检查 30 次/小时。
  - 涉及文件：`apps/api/src/verification/{ownership-probe,verification.service,verification.controller,verification.module}.ts`（新增）、`packages/contracts/src/verification.ts`（新增）、`packages/contracts/src/registry.ts`、`errors.ts`（`CHALLENGE_EXPIRED` 410、`VERIFICATION_FAILED` 422）、`apps/api/src/registry/{platform-prerequisites,registry.service,registry.module,registry.controller}.ts`、`packages/tools/src/index.ts`、schema 与迁移 `20261220092935_verification_credentials`（同时删除 07 的 `endpoint_changed_at`）。
  - 接口与数据变化：`GET/POST /developer/agents/:id/verify`（`{method}` 生成、`{action:"check"}` 检查）；07 阻塞码 `OWNERSHIP_REVERIFY_REQUIRED` → `OWNERSHIP_EXPIRED`。
  - 验证方式：`apps/api/test/verification.int-spec.ts`、`ownership-probe.spec.ts`、`registry-lifecycle.int-spec.ts`（换主机/超期/同主机改路径）。
  - 完成证据：`apps/api/test/verification.int-spec.ts` 9 项通过（DNS、HTTP、按主机复用/换主机/他人不复用、过期 410 与 180 天 EXPIRED、重新生成作废旧值与探测期间过期/被替换 410、并发生成只剩一个且可通过检查、检查等待锁期间被替换 410、主机名规范化、参数权限）；`ownership-probe.spec.ts` 4 项（重定向/非 200/超 4 KB/私网拒绝）；`registry-lifecycle.int-spec.ts` 换主机/超期/同主机改路径。锁相关两项已验证去掉修复时失败。2026-12-20 全量 `pnpm test` 通过（api 194）。
- [x] DES-002 凭据加密存储、使用与撤销（关联 REQ-002、REQ-003）
  - 实现方案：`AgentCredential(id=credentialRef, developerId, agentId 唯一, authType, status ACTIVE/REVOKED, currentVersion, revision, maskedTail?, revokedAt?)`，`AgentCredentialVersion(credentialId, version, host, ciphertext?, iv?, authTag?, wrappedKey?, keyVersion, maskedTail, destroyedAt?)`。信封加密：每个版本随机数据密钥 AES-256-GCM 加密明文，数据密钥由主密钥（`CREDENTIALS_MASTER_KEY`，32 字节 base64）包裹；AAD 绑定凭据 ID、版本、主机、主密钥版本。替换/撤销时把旧版本密钥材料置空并记 destroyedAt（加密粉碎）；触发器禁止删除版本、只允许“未销毁 → 已销毁”一次且其他列不变；部分唯一索引保证每个主机只有一个可用版本。写入：API 先锁 Agent 行（与草稿 PATCH 串行）并核对 `expectedHost` 与草稿当前主机；仓储层占位行 ON CONFLICT DO NOTHING → FOR UPDATE → 校验 expectedRevision → 销毁同主机旧版本 → 插入新版本 → revision+1。撤销同样在行锁内校验 expectedRevision，返回是否实际发生状态转换，审计只依据它。锁顺序统一为 agents → agent_credentials。`SecretValue` 的 toJSON/toString/inspect 只返回占位符。`usableCredentialRef(db, agentId, host, {lock})`：发布复核在事务内加锁（Prisma 7 事务客户端也有 `$transaction`，不能据此判断是否在事务内，改为显式参数）。07 `resolveExecutableVersion` 增加 `CREDENTIAL_REVOKED`（凭据非 ACTIVE 或版本主机无可用凭据）。`KeyWrapper` 接口预留 KMS。
  - 涉及文件：`packages/database/src/repositories/credentials.ts`（新增）、`registry.ts`、`apps/api/src/credentials/*`（新增）、`env.ts`（生产必须配置主密钥、禁止 `VERIFICATION_STUB_FILE`）、`.env.example`、`turbo.json`。
  - 接口与数据变化：`GET/POST/DELETE /developer/agents/:id/credentials`；写入 `{authType:"bearer", secret, expectedRevision, expectedHost}`；撤销 `DELETE ...?expectedRevision=N`（缺少 400、不一致 409）；视图 `{credentialRef, host, authType, status, revision, maskedTail, hostConfigured, updatedAt}`（host 为视图对应的服务端当前主机）。
  - 验证方式：`packages/database/test/credentials.int-spec.ts`、`apps/api/test/credentials.int-spec.ts`、`env.spec.ts`。
  - 完成证据：`packages/database/test/credentials.int-spec.ts` 15 项通过（全库无明文含十六进制、SecretValue 脱敏、同主机替换销毁旧密文、跨主机隔离、写入/撤销修订号冲突、并发首次写入、AAD 绑定与错误主密钥、销毁一次触发器、主密钥格式、撤销后 CREDENTIAL_REVOKED 与恢复、NOT_REFERENCED、发布复核加锁）；`apps/api/test/credentials.int-spec.ts` 9 项（响应/审计/应用日志无明文、前置条件联动、替换后网关只解密新值、修订号 409、晚到撤销 409 与并发撤销审计 1 条、按主机绑定与旧主机提交 409、发布事务锁定、参数权限、无主密钥 503）；`env.spec.ts` 生产必须配置主密钥。database 87 / api 194 全部通过。
- [x] DES-003 隔离与页面（关联 REQ-004、REQ-005）
  - 实现方案：凭据与验证 DTO 使用 `.strict()` 拒绝未知字段（含模型密钥字段）；服务设置页新增“接入”标签：归属验证卡片（方式选择、配置位置与值、生成/重新生成/检查、错误信息）与服务凭据卡片（目标主机、只写不回显的密码框、掩码、“当前主机未配置”、替换、撤销确认；主机变化时清空未提交输入）。凭据写入用 `useSaveCredential` 直接请求，不经 useMutation（避免明文留在 mutation 缓存、离线排队重放），写入成功统一失效重读、409 时同时刷新凭据与 Agent 详情；视图 host 与页面主机不一致时不展示掩码、不提供替换与撤销，并触发刷新。
  - 涉及文件：`apps/web/src/pages/developer/agents/{AccessPanel,AgentSettings}.tsx`、`apps/web/src/features/registry/api.ts`、`apps/web/e2e/{developer-verify.spec,verification-stub,helpers}.ts`、`playwright.config.ts`。
  - 接口与数据变化：无。
  - 验证方式：`apps/web/test/credential-save.spec.tsx`、`e2e/developer-verify.spec.ts`；网关请求快照随 09/13。
  - 完成证据：`apps/web/test/credential-save.spec.tsx` 2 项（请求含 expectedRevision/expectedHost、查询与 mutation 缓存无明文、409 刷新凭据与 Agent）、`access-panel.spec.tsx` 2 项（视图主机不一致时隐藏掩码与操作并刷新）；`e2e/developer-verify.spec.ts` 通过，`pnpm test:e2e` 33/33（2026-12-20）。网关请求快照随 09/13 补测。

## CR 记录

- 首轮 CR 6 条、第 1 轮回归 4 条、第 2 轮回归 3 条均已确认并修复，每条都有回归测试。第 2 轮的 3 条（检查写入与生成同锁、检查只取未过期挑战、凭据视图带 host 防跨主机错配）已用测试验证，但已用完 2 轮回归，没有再交 Codex 复核。
- 顺带修复 07 `seedCapabilities` 并发主键冲突（`createMany skipDuplicates`），E2E 多 worker 时暴露。

## 待确认项

1. 见 requirements.md 待确认项（含用户决定 4：按主机判定）。
2. 迁移 `20261220092935_verification_credentials` 在本机应用后有修改（增加 revision、host 与部分唯一索引）：dev/test 库已手工补差并更新 `_prisma_migrations.checksum`，`prisma migrate status` 与 schema diff 均一致；新环境直接应用最终版本。
