# 07 Agent Registry：注册、版本与发布 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 后端：NestJS 12 模块化单体，模块按 PRD §7.4 拆分 `apps/api/src/registry/`（来源：PRD §7.4、`apps/api/src`）。
- 数据：Prisma 7，表 `agents`、`agent_versions`、`agent_endpoints`、`agent_capabilities`；`(agent_id, version)` 唯一；删除 Agent 不级联删除历史（来源：PRD §10、§10.2）。
- 契约：Zod 4；JSON Schema 校验与 `z.toJSONSchema` 已在 04 使用（来源：`packages/tools/src/registry.ts`）。
- 复用：06 的多角色守卫与 `assertAccessible`、开发者状态；02 的审计；05 的协议契约（protocolVersion、状态模板）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 数据模型与能力字典（关联 REQ-001、REQ-002、REQ-004）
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
  - 完成证据：待开发
- [ ] DES-002 草稿校验（关联 REQ-002）
  - 实现方案：`packages/contracts/src/registry.ts`：`agentDraftSchema`（字段规则、URL 规则、status 模板占位校验）；`validateRestrictedJsonSchema(schema)`：遍历检查远程 `$ref`/`$dynamicRef`、format 白名单、深度与大小，并用 Ajv 编译确认合法。`AGENT_ALLOW_INSECURE_ENDPOINTS` 只在非生产环境放宽 https 要求。
  - 涉及文件：`packages/contracts/src/registry.ts`、`apps/api/src/registry/schema-guard.ts`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`agent-draft.spec.ts`、`schema-guard.spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 状态机、提交与审核（关联 REQ-003、REQ-004、REQ-005）
  - 实现方案：`agentTransitions` 转移表 + `transition(agentId, from[], to)` 条件更新；`submitForReview` 检查前置条件（08 `ownershipVerified(agentId)`、`credentialConfigured`，09 `latestTestPassed(agentId, within 24h)`，通过端口接口注入，未实现前返回未满足）；`approve(agentId, reviewer, note)` 事务内：生成 AgentVersion（快照、Endpoint、能力 Schema、调用 11 `createPriceVersion`）、更新 currentVersionId、旧版本 SUPERSEDED、审计；`reject`、`pause`、`resume`、`disable`、`enable`。
  - 涉及文件：`apps/api/src/registry/{registry.service.ts,transitions.ts,publish.ports.ts}`（新增）。
  - 接口与数据变化：`POST /developer/agents/:id/publish|pause|resume`；审核与禁用服务方法供 18 使用。
  - 验证方式：`registry-lifecycle.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 可执行判定（关联 REQ-006）
  - 实现方案：`packages/database/src/repositories/registry.ts` 的 `resolveExecutableVersion`，健康状态通过可选端口读取（10 接入前返回 UNKNOWN）；返回 `{ok:true, version}` 或 `{ok:false, reason}`。
  - 涉及文件：`packages/database/src/repositories/registry.ts`（新增）。
  - 接口与数据变化：仓储导出。
  - 验证方式：`executable-version.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-005 开发者接口与页面（关联 REQ-002.04、REQ-007）
  - 实现方案：`RegistryController`（`/developer/agents*`，DEVELOPER 角色 + 归属判定）；前端 `/developer/agents`、`/developer/agents/register`（Steps + React Hook Form + Zod 共享 schema）、`/developer/agents/:id/settings`（草稿编辑、版本列表、前置条件清单、提交/暂停）。
  - 涉及文件：`apps/api/src/registry/registry.controller.ts`、`apps/web/src/pages/developer/agents/*`、`apps/web/src/features/registry/*`（新增）。
  - 接口与数据变化：见 requirements.md。
  - 验证方式：`registry-api.int-spec.ts`、`e2e/developer-agents.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 草稿存 JSON 还是拆列：假设 JSON + Zod，发布版本再拆出索引需要的列（protocol、mode、capability）。
2. 见 requirements.md 待确认项。
