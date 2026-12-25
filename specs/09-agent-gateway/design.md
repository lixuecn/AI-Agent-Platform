# 09 Agent Gateway 与受控出站 — 设计

## 技术背景

- Monorepo：pnpm 10 + Turborepo，包名 `@agent-studio/*`，Node ≥ 22、TypeScript 6（来源：`AGENTS.md`「技术栈」）。
- 后端 NestJS 12（ESM，导入带 `.js`）、Prisma 7 + PostgreSQL 16、ioredis；前端 React 19 + antd 6 + TanStack Query 5；跨端契约用 Zod 4，放在 `packages/contracts`（来源：`AGENTS.md`「技术栈」）。
- 包通过 `dist` 被 api、web 引用，改动后需先运行 `pnpm turbo build --filter='./packages/*'`（来源：`AGENTS.md`「目录结构」、[07 design](../07-agent-registry/design.md)）。
- 可复用模块：
  - `packages/tools` 的 `isBlockedAddress`（Node `BlockList` 网段表）、`validateImage`（sharp 完整解码），以及已有依赖 `file-type`（来源：`packages/tools/src`，04 实现）；
  - `packages/contracts` 的 `createAgentProtocolSchemas`、`redactObject`、`normalizeHostname`（来源：05、07、08 的实现）；
  - api 的 `RateLimiter` / `rateKey`、`AuditService`、08 的 `CredentialsService` 与 `VerificationService`（来源：`apps/api/src`）。
- 示例服务：`agent-provider-service/src/server.mjs`（零依赖，mock 模式），用于集成测试与 E2E（来源：`AGENTS.md`「目录结构」，05 实现）。
- 本机没有 Docker；PostgreSQL 用 Postgres.app，Redis 从源码编译（来源：`AGENTS.md`「本机环境」）。
- 测试命令：`pnpm typecheck && pnpm lint`、`pnpm test`（串行）、`pnpm test:e2e`、`pnpm test:provider`（来源：`AGENTS.md`「常用命令」）。

## 与原设计的差异

1. **网段判定**：未引入 `ipaddr.js`，复用 tools 的 `isBlockedAddress`（Node `BlockList`）。IPv4 映射的 IPv6 地址先还原再判定；十进制、八进制、十六进制形式的 IP 由 WHATWG URL 解析器规范化。原待确认项 1 因此取消。
2. **出站实现**：未使用 undici，改用 `node:http`/`node:https`，设置 `agent:false` 并自定义 `lookup`，把连接固定到已校验的 IP；同时保留 `servername`，SNI 与证书校验仍按原主机名进行。
3. **Ajv**：复用 07 已引入的 `ajv`（Ajv2020，`validateFormats:false`）。原待确认项 2 因此取消。
4. **接口测试页面**：不新增 `/developer/agents/:id/test` 路由，改为在服务设置页增加「测试」标签页，与「接入」「发布」放在一起。
5. **同步执行（用户决定）**：测试在请求内同步完成。总时限为 min(timeoutSeconds, 120s)，每个 Agent 每分钟最多 5 次、并发 1。
6. **样例输入（用户决定）**：样例输入由开发者在测试页填写，按 inputSchema 的 `examples`/`default` 预填，提交前校验。
7. **测试前置条件**：测试前必须完成主机归属验证（防止把平台当作代理）并为该主机配置凭据。凭据按主机解密（`resolveForHost`），因为草稿尚无发布版本。
8. **契约检查逻辑**：在 `packages/agent-gateway/src/interface-test.ts` 中重新实现。05 的 `runProviderContract` 假设的 baseUrl 布局与注册的任意 executeUrl 不符，不迁移；检查项与 05 保持一致（例如 409 必须带协议错误结构）。
9. **只认契约记录**：只有 CONTRACT 模式的测试记录计入 07 的发布前置条件。
10. **E2E 环境**：另起一组允许本地 http 的 API（3101）与 web（4174，vite preview 需加 `--bypass-lock`），供 09 用例使用。主 E2E API 继续按生产规则拒绝 http，避免影响 07 的「服务端校验失败」用例。
11. **范围外**：调用记录持久化与 Worker 接入（REQ-002 的调用方）由 13 完成，产物存储由 14 完成；本目录只提供网关包与接口测试。

## 设计项

- [x] DES-001 SafeHttpClient（关联 REQ-001）
  - 实现方案：
    - **地址检查**：`checkUrl` 拒绝非 http(s)、用户信息、非 443 端口（安全模式）。`resolveAllowed` 解析全部 A/AAAA 记录，任一地址不允许即拒绝。
    - **连接**：用自定义 `lookup` 固定连接地址，不跟随 3xx。连接超时 5 秒，另有总时长计时器；响应体流式计数，超限立即中止（先结算错误再 destroy）。
    - **时限与取消**：DNS 解析同样受总时限和取消信号约束，超时或取消后的解析结果不会发起连接。
    - **是否已发出**：连接建立后（https 为 TLS 握手后）即视为请求可能已发出，`requestSent=true`。
    - **开发模式**：`allowInsecure`（`NODE_ENV!=='production' && AGENT_ALLOW_INSECURE_ENDPOINTS`）放行 http 与回环、私有网段。metadata、链路本地、0.0.0.0、CGNAT 始终拒绝。
    - **复用**：08 的 HTTP 归属探测已改用本客户端。
  - 涉及文件：
    - `packages/agent-gateway/{package.json,tsconfig.json,tsup.config.ts,vitest.config.ts}`（新增）；
    - `src/transport/{errors,policy,safe-client}.ts`（新增）；
    - `apps/api/src/gateway/gateway.module.ts`（新增）；
    - `apps/api/src/verification/{ownership-probe,verification.module}.ts`。
  - 接口与数据变化：包导出 `SafeHttpClient`、`checkUrl`、`isAddressAllowed`、`OutboundError`、`MAX_CALL_RESPONSE_BYTES`（1 MB）、`MAX_ARTIFACT_BYTES`（20 MB）。
  - 验证方式：`packages/agent-gateway/test/ssrf.spec.ts`、`apps/api/test/ownership-probe.spec.ts`。
  - 完成证据：2026-12-20，`ssrf.spec.ts` 39 项通过：
    - 回环、私网、CGNAT、metadata、IPv6 ULA/链路本地、IPv4 映射、十进制/八进制/十六进制 IP、混合解析、DNS 失败都被拒绝，且未发出请求；
    - DNS 重绑定只解析一次；302 不跟随；声明长度超限与流式超限都被截断；
    - 超时、连接失败、读取中断分别归类；HTTPS 固定地址后仍按主机名校验证书；
    - CR：慢 DNS 超时或被取消后不发请求；写入期间断连标记为可能已发出。
    - `ownership-probe.spec.ts` 4 项通过。
- [x] DES-002 统一结果、适配器与错误分类（关联 REQ-002、REQ-003）
  - 实现方案：
    - **入口**：`AgentGateway.invoke` 依次检查外发授权、校验 inputSchema、经 `CredentialResolver` 取凭据，再按协议选择适配器。适配器有 `marketplace-http-v1`（execute 与 queryStatus）和 `legacy-messages`（prompt，缺失时取 text → messages）。
    - **输出**：结果按 outputSchema 与 allowedArtifactTypes 校验。`simulated` 为三态（true / false / 未声明 null）。
    - **分类（PRD §8.7）**：
      - 400/422 → 永久失败；
      - 401/403 → 鉴权失败，并标记凭据告警；
      - 404/410 → 地址不存在；
      - 409 → 冲突；
      - 429/503 → RETRYABLE，一律标记可能已执行（`retryable` 与幂等声明都不能证明未受理）；
      - 其他 5xx、已发出后的网络错误或超时 → UNKNOWN；
      - 2xx 内容无效 → 协议错误。
    - **自动重试**：只有在请求未发出，或服务支持幂等时，才允许同键自动重试。legacy-messages 一律视为不支持幂等。
    - **脱敏**：外部消息去掉已知凭据、Bearer、常见密钥格式与长随机串后截断。结构化摘要的键名同样脱敏，序列化后再整体检查一次已知凭据。
    - **Schema 执行**：
      - Ajv 使用自定义正则引擎：先按 contracts 的 `patternSafetyIssue` 拒绝危险写法（与 07 注册校验共用），再在 vm 上下文中执行，单次校验的正则预算为 200 ms，超时即中断；
      - 校验函数抛出的异常（如循环引用导致的栈溢出）转换为明确的失败结果；
      - 07 注册时拒绝不消耗输入的循环引用。
    - **轮询参数**：pollAfterMs 夹紧到 1–60 s；受理超时 30 s，状态查询超时 15 s。
  - 涉及文件：
    - `packages/agent-gateway/src/{types,classify,redact,schema,gateway,index}.ts`、`src/adapters/{common,marketplace-http-v1,legacy-messages}.ts`（新增）；
    - `packages/contracts/src/{agent-protocol,registry}.ts`（`ProtocolAttachment` 导出、`patternSafetyIssue`）；
    - `apps/api/src/registry/schema-compile.ts`。
  - 接口与数据变化：
    - 包导出 `AgentGateway`、`InvocationOutcome` 判别联合、`classifyHttpStatus`、`classifyOutboundError`、`redactText`、`redactValue`、`schemaIssues`；
    - contracts 导出 `patternSafetyIssue`。
  - 验证方式：`gateway.spec.ts`、`adapters.int-spec.ts`（对 05 示例服务 mock 模式）、`packages/contracts/test/schema-guard.spec.ts`、`apps/api/test/schema-compile.spec.ts`。
  - 完成证据：2026-12-20：
    - `gateway.spec.ts` 32 项通过：逐个状态码分类、Retry-After、legacy 不自动重试、脱敏（含键名回显）、网络层分类；CR 增加危险 pattern 拒绝编译、多项式回溯 200 ms 内中断、自引用 Schema 返回失败、不同 pattern 不串用。
    - `adapters.int-spec.ts` 6 项通过：同步、异步轮询、legacy 的 simulated 为 null、401、409/400、未授权或输入不合法或凭据不可用时不发请求。
    - contracts `schema-guard.spec.ts` 10 项通过，含危险与安全 pattern 各一组（日期等固定次数分组可以通过）。
    - api `schema-compile.spec.ts` 4 项通过。
- [x] DES-003 接口测试（关联 REQ-004）
  - 实现方案：
    - **检查项**：`runInterfaceTest` 依次检查健康（不带凭据）、缺少或错误凭据被拒（401/403）、input.schema、执行、同步时限、异步轮询至终态、output.schema、同键重放、同键不同输入返回 409（必须带协议错误结构）、非法请求返回 400/422 与错误结构、查询不存在的任务返回 404。
    - **冲突输入**：「不同输入」由候选值构造：字符串追加、替换末字符、截短，换一个枚举值，数字 ±1，布尔取反。用 JSON 语义比较排除等价值，并预先按 inputSchema 校验；构造不出时标为不适用。
    - **截止信号**：全部请求共用一个绝对截止信号，可叠加调用方的取消信号。
    - **sample 模式**：只做调用相关的检查。
    - **API 服务**：
      - 测试前置：草稿完整，主机归属已验证，该主机已配置凭据；
      - 限流：键 `rateKey('agent-test', agent.id)`，每分钟 5 次；
      - 并发锁：Redis `SET NX PX 150s`，每 5 秒检查一次锁是否仍归自己，锁失效时中止测试且不写记录；
      - 保存：在事务内锁定 Agent 行；若已有更晚开始的测试落库，拒绝写入；记录逐项结果、脱敏摘要、所用凭据 ID 与版本、startedAt，并写入审计 `agent_test.run`。
    - **前置条件判定**：取 startedAt 最新的 CONTRACT 记录。凭据替换或撤销后报 `INTERFACE_TEST_CREDENTIAL_CHANGED`。审核通过时，在事务内复核：测试已通过、草稿修订号一致、凭据版本仍是当前版本。
    - **页面**：设置页「测试」标签页提供模式选择、样例输入、逐项结果、mock/live/未声明标识、过期提示、摘要和最近记录。
  - 涉及文件：
    - `packages/agent-gateway/src/interface-test.ts`（新增）；
    - `packages/contracts/src/agent-test.ts`（新增），`index.ts`、`registry.ts`（新阻塞码）；
    - `packages/database/prisma/schema.prisma`；迁移 `20261221013309_agent_test_records`、`20261221015305_agent_test_credential_version`、`20261221020627_agent_test_started_at`；
    - `packages/database/src/repositories/credentials.ts`（`resolveForHost`、`liveCredentialVersion`）；
    - `apps/api/src/agent-tests/*`（新增），`app.module.ts`；
    - `apps/api/src/credentials/credentials.service.ts`；
    - `apps/api/src/registry/{platform-prerequisites,publish.ports,registry.service}.ts`；
    - `apps/web/src/features/registry/api.ts`、`apps/web/src/pages/developer/agents/{TestPanel.tsx（新增）,AgentSettings.tsx}`；
    - `apps/web/playwright.config.ts`、`apps/web/e2e/developer-agent-test.spec.ts`（新增）。
  - 接口与数据变化：
    - `POST /api/v1/developer/agents/:id/test {mode, input}`（200），`GET /api/v1/developer/agents/:id/tests`；
    - 新增 `agent_test_records` 表；新增发布阻塞码 `INTERFACE_TEST_CREDENTIAL_CHANGED`。
  - 验证方式：`interface-test.int-spec.ts`、`apps/api/test/agent-test.int-spec.ts`、`packages/database/test/credentials.int-spec.ts`、`e2e/developer-agent-test.spec.ts`。
  - 完成证据：2026-12-20：
    - `interface-test.int-spec.ts` 12 项通过：同步与异步契约全部通过、legacy 跳过不适用项、错误凭据（AT-06）、样例输入不合法、不合规服务逐项失败、时限用尽；CR 增加截止信号中止慢调用、maxLength 下仍能构造冲突输入、单值枚举和对象枚举标为不适用、空正文 409 判为失败。
    - api `agent-test.int-spec.ts` 10 项通过：通过并解除前置、草稿修改后过期、错误凭据、sample 不计入、测试前置 409、限流与并发；CR 增加凭据替换或撤销后要求重测、UUID 大小写共用锁与限流、审核期间换凭据时审批被拒、过期写入被拒。
    - database `credentials.int-spec.ts` 15 项通过（含按主机解密）。
    - E2E 2 项通过：对示例服务逐项通过后发布前置清零，页面不含 Token；错误凭据时显示未通过并出现「最近一次接口测试未通过」。
- [x] DES-004 产物隔离下载（关联 REQ-005）
  - 实现方案：
    - `downloadArtifact` 经 SafeHttpClient 下载（≤ 20 MB），用 `file-type` 按魔数识别实际类型。
    - 图片：只接受 png、jpeg、webp，实际类型须与声明一致，再调用 `validateImage` 完整解码。实际或声明为图片却未按 image 声明的一律拒绝。
    - 其他二进制：实际类型须与声明 MIME 一致。
    - 无魔数内容：只接受 text/plain、text/markdown、text/csv、application/json，且须为 UTF-8、不能像 HTML；JSON 还须能解析。
  - 涉及文件：`packages/agent-gateway/src/artifacts/download.ts`（新增）。
  - 接口与数据变化：包导出 `downloadArtifact`、`ArtifactRejectedError`。
  - 验证方式：`artifact-download.spec.ts`。
  - 完成证据：2026-12-20，`artifact-download.spec.ts` 6 项通过：合法图片、HTML/JPEG/损坏图片冒充 PNG、私网与 metadata 地址、类型不允许、超限与 404、文本类各分支；CR 增加损坏 PNG 声明为 file 被拒。

## 全量验证（2026-12-20）

- `pnpm typecheck && pnpm lint`：通过（14 个任务）。
- `pnpm test`：全部通过（contracts 50、database 88、tools 136、agent-gateway 95、api 205、web 36、worker 4、agent-runtime 11）。
- `pnpm test:e2e`：35 项通过。
- `pnpm test:provider`：46 项通过。

## 待确认项

1. **出站形态**：P0 在进程内实现 SafeHttpClient。生产环境仍需叠加网络层出口策略（19）（requirements 待确认项 1）。
2. **Schema 正则策略**：采用静态规则加运行时 vm 时限（200 ms）。若需要可证明的线性执行，需引入 RE2 类依赖（AGENTS.md 之外），待确认。
3. **审核时复核**：审核通过时复核测试的通过状态、草稿版本与凭据版本，不复核 24 小时时效（避免审核排队导致失效）。
4. pollAfterMs 上下限、响应大小上限、legacy 输入映射沿用 requirements 中的假设。

## 长任务支持（2026-12-25，用户决定）

背景：接口测试原来要求异步任务在 min(超时秒数, 120 秒) 内到达终态，把“协议是否正确”和“任务要跑多久”混在一起测。真实出图 120.2 秒的服务因此无法通过。用户决定：拆成两段，端到端结果作为提交审核的必要条件。上限配置见 [07](../07-agent-registry/design.md#长任务支持2026-12-25用户决定)。

- 第一段：协议测试（请求内完成，总时限仍为 min(超时秒数, 120 秒)）。
  - 健康、鉴权、输入 Schema、异步受理（202）、幂等重放、409、错误结构、不存在任务 404 照旧。
  - 状态查询改为“状态查询格式”：受理后最多等待 15 秒（`PROTOCOL_STATUS_WINDOW_MS`），期间按 pollAfterMs（不超过 1 秒）查询。响应合法（ACCEPTED/RUNNING 或终态）即通过；15 秒内到达终态则当场检查输出，测试直接结束。
  - 仍未终态时，“异步任务在 N 秒内完成”与“输出符合 outputSchema”两项记为 `pending`，报告返回 `pendingE2e`（invocationId、externalTaskId、pollAfterMs、已观察到的状态）。
  - 同步模式不变。
- 第二段：端到端（后台）。
  - API 写测试记录时同事务写 Outbox `agent-test-status`（投递到 agent-status 队列），记录 `e2e_status = PENDING`、截止时间 = 测试开始 + 超时秒数，以及网关目标快照（地址、Schema、产物类型、超时）。
  - Worker 每次查询先以 `e2e_poll_count` 条件递增认领；按 13 的 `pollDelayMs` 退避（1–60 秒）安排下一次。
  - 结束条件：成功（检查输出 Schema 与产物类型）、服务方报告失败、永久错误、超过截止时间、凭据已替换或撤销、同一 Agent 同模式有更新的测试（“已被新的测试取代”）。网络类暂时失败继续重试到截止时间。
  - 结束时条件更新记录：逐项结果、`passed`、`simulated`、脱敏结果摘要、`duration_ms`（从测试开始算）、`completed_at`。
  - 恢复：13 的恢复器每 15 秒补投排期已过 60 秒仍未处理的端到端查询。
- 提交审核：最近一次契约测试的 `e2e_status` 为 PENDING 时，前置条件显示“端到端测试进行中”，不能提交；FAILED 视为未通过。
- 并发：协议测试仍受并发锁约束（同一 Agent 同时一个）。端到端阶段不占锁，新测试开始后旧记录在下一次查询时结束为“已被新的测试取代”。
- 前端：结果卡片支持 `pending` 状态；端到端进行中时每 5 秒刷新测试记录。
- 涉及文件：`packages/agent-gateway/src/interface-test.ts`、`packages/contracts/src/{agent-test,jobs}.ts`、`packages/database/prisma/schema.prisma` 与迁移、`apps/api/src/agent-tests/agent-tests.service.ts`、`apps/api/src/registry/platform-prerequisites.ts`、`apps/worker/src/execution/agent-test-poll.ts`（新增）、`apps/worker/src/{queues/execution,outbox/dispatcher,execution/recovery}.ts`、`apps/web/src/pages/developer/agents/TestPanel.tsx`。
- 状态（2026-12-25）：已实现并通过本机全量测试与真实服务验证，证据见 [task.md](task.md) LT-09；Codex CR 第 1 轮不通过（8 项已修复），第 2 轮通过（2026-12-25），记录见 [09 task.md](../09-agent-gateway/task.md#长任务支持-cr-记录)。
