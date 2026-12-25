# 07 Agent Registry：注册、版本与发布 — 设计

## 技术背景

> 技术背景来源：[AGENTS.md](../../AGENTS.md)（2026-12-20 按用户要求补写）、PRD 与现有代码。

- 后端：NestJS 12 模块化单体，模块按 PRD §7.4 拆分 `apps/api/src/registry/`（来源：PRD §7.4、`apps/api/src`）。
- 数据：Prisma 7，表 `agents`、`agent_versions`、`agent_endpoints`、`agent_capabilities`；`(agent_id, version)` 唯一；删除 Agent 不级联删除历史（来源：PRD §10、§10.2）。
- 契约：Zod 4；JSON Schema 校验与 `z.toJSONSchema` 已在 04 使用（来源：`packages/tools/src/registry.ts`）。
- 复用：06 的多角色守卫与 `assertAccessible`、开发者状态；02 的审计；05 的协议契约（protocolVersion、状态模板）。
- 包消费方式：`@agent-studio/contracts`、`@agent-studio/database` 经 `dist` 导出，改动后需先 `turbo build` 再跑 api 测试（来源：两包 `package.json` 的 `exports`）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`、AGENTS.md）。

## 设计项

- [x] DES-001 数据模型与能力字典（关联 REQ-001、REQ-002、REQ-004）
  - 实现方案：
    - `Capability(id PK, name, category, description, enabled)` + 种子。
    - `Agent(id, developerId, name, status, visibility, currentVersionId?, draft Json, draftRevision, pausedAt?, disabledAt?, disabledReason?, createdAt, updatedAt)`：草稿以 JSON 保存并用 Zod 校验，避免草稿阶段大量可空列。
    - `AgentVersion(id, agentId, version, snapshot Json, protocolVersion, executionMode, priceVersionId?, limits Json, dataPolicy, credentialRef?, status ACTIVE/SUPERSEDED, publishedAt, publishedBy)`；`(agentId, version)` 唯一；触发器禁止 UPDATE snapshot 等冻结列（沿用 03 `forbid_mutation` 做法）。
    - `AgentEndpoint(id, agentVersionId?, agentId, executeUrl, healthUrl, statusUrlTemplate?, cancelUrlTemplate?, host, verifiedAt?)`。
    - `AgentCapability(agentVersionId, capabilityId, inputSchema Json, outputSchema Json)`；索引 capabilityId。
    - 索引：agents(status, visibility)、agent_versions(agentId, status)。
  - 涉及文件：`packages/database/prisma/schema.prisma`、迁移、`prisma/seed.ts`（能力种子）（修改/新增）。
  - 接口与数据变化：新增 5 张表。
  - 验证方式：`registry-constraints.int-spec.ts`（唯一约束、冻结列不可改）。
  - 完成证据：已完成。迁移 `20261220082244_registry`（5 张表、`agent_versions_frozen` 触发器、Endpoint/能力 `forbid_mutation`、每个 Agent 至多一个 ACTIVE 版本的部分唯一索引、状态 CHECK）与 `20261220120000_registry_hardening`（CR 修复：`review_round` 及回填；版本行只允许 ACTIVE→SUPERSEDED 更新，空操作更新也拒绝；`agent_version_children_sealed` 触发器要求 Endpoint 与能力只能在创建版本的同一事务写入）。能力种子 `seedCapabilities` 幂等且不覆盖管理员修改。**与原方案的差异**：
    - Agent 增加 `draftStatus`（CLEAN/EDITING/VERIFYING/IN_REVIEW/REJECTED）区分已发布 Agent 的待发布修改，`status` 保持 PRD §4.4 总体状态；（原 `endpointChangedAt` 已在 08 移除：重新验证改为按主机判定，见 requirements 待确认项 5；阻塞码 `OWNERSHIP_REVERIFY_REQUIRED` 改为 `OWNERSHIP_EXPIRED`）、`reviewRound`（审核轮次）、`submittedAt`、`reviewNote`、`disabledFromStatus`。
    - `AgentVersion` 增加冻结的 `visibility`、`priceMode`、`priceCredits`；`priceVersionId` 在 11 接入前为空。
    - Endpoint 只挂在版本上（`agentVersionId` 必填），草稿地址保存在 `Agent.draft`；`verifiedAt` 由 08 提供，不放在本表。
  - 验证结果：`registry-constraints.int-spec.ts` 8 项通过（含封存与空操作更新回归，已确认删除封存触发器时用例失败）；迁移升级路径在临时库验证（审核中的记录回填为第 1 轮）。
- [x] DES-002 草稿校验（关联 REQ-002）
  - 实现方案：`packages/contracts/src/registry.ts`：`agentDraftSchema`（字段规则、URL 规则、status 模板占位校验）；`validateRestrictedJsonSchema(schema)`：遍历检查远程 `$ref`/`$dynamicRef`、format 白名单、深度与大小，并用 Ajv 编译确认合法。`AGENT_ALLOW_INSECURE_ENDPOINTS` 只在非生产环境放宽 https 要求。
  - 涉及文件：`packages/contracts/src/registry.ts`、`apps/api/src/registry/schema-guard.ts`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`agent-draft.spec.ts`、`schema-guard.spec.ts`。
  - 完成证据：已完成。`packages/contracts/src/registry.ts`：`createAgentDraftSchemas({allowInsecureEndpoints})` 返回 partial/complete 两个严格 Schema 与跨字段规则；`validateRestrictedJsonSchema` 关键字白名单、format 白名单、深度 ≤ 8、≤ 32 KB、`$schema` 仅 2020-12、required/type 不重复、examples 为数组、`$ref` 必须解析到经过检查的子 Schema（先整体百分号解码再按 JSON Pointer 分段）；`checkEndpointUrl`：https、无 userinfo/片段、生产只允许 443、生产拒绝 IP 字面量/单标签/内网后缀、凭据查询键名规范化识别、模板占位符只能在路径中。服务端 `apps/api/src/registry/schema-compile.ts` 用 Ajv 2020（不配置 loadSchema）做元 Schema 校验与编译，保存、提交前置检查、审核通过时都执行。**与原方案的差异**：受限检查放在 contracts（前后端共用），Ajv 编译放在 api 的 `schema-compile.ts`（原写 `schema-guard.ts`）；`ajv@^8.20.0` 成为 api 的直接依赖（此前已是间接依赖）。
  - 验证结果：`agent-draft.spec.ts` 11 项、`schema-guard.spec.ts` 9 项、`schema-compile.spec.ts` 3 项通过。
- [x] DES-003 状态机、提交与审核（关联 REQ-003、REQ-004、REQ-005）
  - 实现方案：`agentTransitions` 转移表 + `transition(agentId, from[], to)` 条件更新；`submitForReview` 检查前置条件（08 `ownershipVerified(agentId)`、`credentialConfigured`，09 `latestTestPassed(agentId, within 24h)`，通过端口接口注入，未实现前返回未满足）；`approve(agentId, reviewer, note)` 事务内：生成 AgentVersion（快照、Endpoint、能力 Schema、调用 11 `createPriceVersion`）、更新 currentVersionId、旧版本 SUPERSEDED、审计；`reject`、`pause`、`resume`、`disable`、`enable`。
  - 涉及文件：`apps/api/src/registry/{registry.service.ts,transitions.ts,publish.ports.ts}`（新增）。
  - 接口与数据变化：`POST /developer/agents/:id/publish|pause|resume`；审核与禁用服务方法供 18 使用。
  - 验证方式：`registry-lifecycle.int-spec.ts`。
  - 完成证据：已完成。`registry.service.ts`：
    - 草稿修改按读取到的 `draftRevision` 与 `currentVersionId` 条件更新；
    - `submit` 行锁 + 前置条件（422 列出未满足项与字段问题），每次提交 `reviewRound + 1`；
    - `approve` / `reject` 须匹配 `draftRevision` 与 `reviewRound`，审核者不能是所有者；`approve` 事务内先把旧版本标为 SUPERSEDED，再创建新版本（含 Endpoint 与能力），凭据引用取自 08 端口；
    - `pause` / `resume` 用转移表条件更新；`disable` 记录禁用前状态，`enable` 恢复；
    - 审核队列排除禁用服务，游标分页。

    **与原方案的差异**：
    - 前置条件端口为 `PublishPrerequisites`（`ownershipVerifiedAt`、`credentialRef`、`latestInterfaceTest`）。默认实现一律“未满足”，08/09 接入前生产无法提交。
    - `credentialRef` 不再由开发者在草稿中填写。
    - 价格版本在 11 接入前不生成，价格冻结在版本列中。
    - 增加管理接口 `/admin/agents`：审核队列、详情、approve、reject、disable、enable。审核界面在 18。
  - 验证结果：`registry-lifecycle.int-spec.ts` 15 项通过，覆盖：
    - 前置条件各阻断项；首次发布与版本 2；驳回再提交；
    - 审核权限；并发审核（两种获胜顺序）；
    - 审核轮次；凭据冻结；PATCH 与首次审核交错；携带未来版本号的 PATCH 交错；
    - 审核队列过滤与分页；暂停、恢复、禁用。

    两个交错用例都已确认：撤掉修复后会失败。
- [x] DES-004 可执行判定（关联 REQ-006）
  - 实现方案：`packages/database/src/repositories/registry.ts` 的 `resolveExecutableVersion`，健康状态通过可选端口读取（10 接入前返回 UNKNOWN）；返回 `{ok:true, version}` 或 `{ok:false, reason}`。
  - 涉及文件：`packages/database/src/repositories/registry.ts`（新增）。
  - 接口与数据变化：仓储导出。
  - 验证方式：`executable-version.int-spec.ts`。
  - 完成证据：已完成。`resolveExecutableVersion(db, agentId, {version?, viewerId?, healthOf?})` 依次判定 NOT_FOUND、DISABLED、PAUSED、NOT_PUBLISHED、DEVELOPER_INACTIVE（用户 ACTIVE + DEVELOPER 角色 + 资料 APPROVED）、指定版本、PRIVATE、OFFLINE。可见性同时看 Agent 当前可见性与所取版本的冻结值，指定公开旧版本号不能绕过当前私有设置。已建立调用的历史版本授权由 12/13 的调用记录负责。
  - 验证结果：`executable-version.int-spec.ts` 4 项通过。
- [x] DES-005 开发者接口与页面（关联 REQ-002.04、REQ-007）
  - 实现方案：`RegistryController`（`/developer/agents*`，DEVELOPER 角色 + 归属判定）；前端 `/developer/agents`、`/developer/agents/register`（Steps + React Hook Form + Zod 共享 schema）、`/developer/agents/:id/settings`（草稿编辑、版本列表、前置条件清单、提交/暂停）。
  - 涉及文件：`apps/api/src/registry/registry.controller.ts`、`apps/web/src/pages/developer/agents/*`、`apps/web/src/features/registry/*`（新增）。
  - 接口与数据变化：见 requirements.md。
  - 验证方式：`registry-api.int-spec.ts`、`e2e/developer-agents.spec.ts`。
  - 完成证据：已完成。`RegistryController`：`GET /capabilities`；`/developer/agents` GET/POST、`:id` GET/PATCH、`:id/publish|pause|resume`（DEVELOPER，非本人 404）；`/admin/agents`（REVIEWER/ADMIN，禁用与解除仅 ADMIN）。

    前端页面：
    - `AgentList`；
    - `RegisterAgent`：5 步，前端宽松预检，服务端错误跳回对应步骤；
    - `AgentSettings`：配置、发布、版本三个标签页。
      - 有未保存修改时禁止提交审核。
      - 以表单所基于的草稿版本做条件更新。其他页面保存后：有本地修改时保留并提示，否则自动载入。
      - 聚焦标签页时重新读取。
      - 清空的字段发送 null（标签空数组原样保留）。
  - 验证结果：`registry-api.int-spec.ts` 8 项、`agent-draft-form.spec.ts` 3 项、`e2e/developer-agents.spec.ts` 5 项通过（含未保存禁止提交、清空后重新加载、其他页面保存的 E2E）。

## 待确认项

1. 草稿存 JSON 还是拆列：已按 JSON + Zod 实现，发布版本拆出 protocol、mode、visibility、价格与能力。
2. 见 requirements.md 待确认项。
3. 生产模式拒绝所有 IP 字面量（含公网 IP），只允许公网域名：比 requirements 待确认项 3 的“拒绝私网地址”更严格，便于 08 做域名归属验证；如需支持公网 IP 再放宽。DNS 解析结果的私网检查由 08/09 出站时负责。

## 后续修复验收

- [x] 恢复与撤销按开发者申请、Agent 的顺序加锁。恢复事务通过 `lockDeveloperOf` 获取申请行共享锁，复核账号、角色及申请状态，再按所有者和暂停状态更新。撤销先提交时，已通过守卫的恢复请求返回 409。恢复先提交时，撤销事务随后暂停服务。
- [x] 审核详情通过 `materials` 白名单返回服务说明、能力、协议、价格、数据声明和输入输出 Schema。执行与健康检查地址仅返回主机名。当前版本快照只用于服务端计算字段差异，不加载历史版本列表。开发者本人仍能查看草稿和版本快照。

2026-12-23 运行 `pnpm --filter @agent-studio/api test:int admin-review registry-lifecycle registry-api verification admin-access`，51 项通过。`apps/api/test/admin-review.int-spec.ts` 固定守卫通过后撤销先提交的顺序，断言恢复失败、服务保持暂停且无恢复审计，并对比管理员与开发者详情的返回范围。contracts、api、web 类型检查和变更代码 ESLint 通过，api、web、worker 及依赖构建 10/10 通过。

Playwright 运行 `admin.spec.ts` 和 `developer-agents.spec.ts`，Chromium 7/7 通过，覆盖管理员审核发布及开发者草稿操作。

## 长任务支持（2026-12-25，用户决定）

背景：qwen-image-3.0 单张出图 80–120 秒，视频类更长。原来的异步超时上限写死 600 秒（待确认项 1 的假设值），长任务注册不了。用户决定：默认上限 3600 秒，可配置，最高 24 小时。接入测试与派发的配套改动见 [09](../09-agent-gateway/design.md#长任务支持2026-12-25用户决定)、[13](../13-job-dispatch/design.md#长任务支持2026-12-25用户决定)。

- 规则（本目录是定义方）：
  - `AGENT_LIMITS.asyncTimeoutSeconds` 改为默认值 3600；新增硬上限 `ASYNC_TIMEOUT_HARD_MAX_SECONDS = 86400`。同步上限 120 秒不变。
  - API 环境变量 `AGENT_ASYNC_TIMEOUT_MAX_SECONDS`（默认 3600，取值 120–86400）决定部署实际允许的异步上限。`createAgentDraftSchemas` 增加 `asyncTimeoutMaxSeconds` 选项，草稿保存与提交审核都按它校验。
  - 新增 `GET /developer/agents/limits`，返回 `{ syncTimeoutMaxSeconds, asyncTimeoutMaxSeconds }`。注册表单按它显示上限与校验；接口失败时表单按默认值 3600 显示，最终以服务端校验为准。
  - 已发布版本不受之后调低配置的影响：版本的超时在发布时已校验，运行期只按硬上限截断（见 13）。
- 涉及文件：`packages/contracts/src/registry.ts`、`apps/api/src/config/env.ts`、`apps/api/src/registry/registry.{controller,service}.ts`、`apps/api/src/agent-tests/agent-tests.service.ts`、`apps/web/src/features/registry/api.ts`、`apps/web/src/pages/developer/agents/AgentDraftForm.tsx`、`.env.example`。
- 状态（2026-12-25）：已实现并通过本机全量测试与真实服务验证，证据见 [task.md](task.md) LT-07；Codex CR 第 1 轮不通过（8 项已修复），第 2 轮通过（2026-12-25），记录见 [09 task.md](../09-agent-gateway/task.md#长任务支持-cr-记录)。
