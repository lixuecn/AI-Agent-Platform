# 06 Agent 创建与管理 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 表：`agents(id, owner_id, name, visibility, status, published_version_id)`、`agent_versions(id, agent_id, version, config_json, created_at)`、`agent_tool_grants(agent_version_id, tool_id, scope_json)`；`agent_versions(agent_id, version)` 唯一；历史不因删除级联丢失（来源：PRD §8）。
- Agent 状态 DRAFT、IN_REVIEW、PUBLISHED、REJECTED、DISABLED（来源：PRD §4.4）。
- 前端：React + Ant Design + React Hook Form + Zod（来源：PRD §7.1）。
- 可复用模块：05 的 `agentRuntimeConfigSchema`、`ModelCatalog`（[05 design](../05-agent-runtime/design.md)）；04 的 `Tool` 表与 `ToolRegistry`；02 的 `Roles` 守卫、`assertOwned`、`AuditService`、头像上传逻辑。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 数据模型（关联 REQ-002、REQ-003、REQ-004、REQ-006）
  - 实现方案：
    - `Agent`：id、ownerId、name、description、categoryId?、tagIds String[]、avatarKey?、visibility（PRIVATE/PUBLIC）、status（DRAFT/IN_REVIEW/PUBLISHED/REJECTED/DISABLED）、statusBeforeDisable?、disabledByAdmin Boolean、autoAccept Boolean、referenceCredits Int、draftConfig Json、publishedVersionId?、isBuiltin Boolean、createdAt、updatedAt。
    - `AgentVersion`：id、agentId（FK，`onDelete: Restrict`）、version Int、config Json（`AgentRuntimeConfig` 快照，含 name/description/referenceCredits 冗余）、reviewStatus（PENDING_REVIEW/APPROVED/REJECTED）、reviewComment?、reviewedBy?、reviewedAt?、createdAt；唯一 (agentId, version)；触发器禁止修改 `config`、`version`、`agent_id`。
    - `AgentToolGrant`：agentVersionId、toolId、toolVersion、scope Json（默认 `{}`）；主键 (agentVersionId, toolId)。
    - `AgentCategory`（id、name、sort）、`AgentTag`（id、name、sort）。
  - 涉及文件：`packages/database/prisma/schema.prisma`（修改）、迁移（含触发器 SQL）。
  - 接口与数据变化：新增 5 张表。
  - 验证方式：`agents-constraints.int-spec.ts`（版本唯一、config 不可改、有版本时不能删除 Agent 行）。
  - 完成证据：待开发
- [ ] DES-002 配置校验（关联 REQ-001）
  - 实现方案：`packages/contracts/src/agents.ts`：`agentDraftSchema`（宽松，名称必填，其余可选）与 `agentPublishSchema`（完整）；把元数据（名称、简介、分类、标签、可见性、参考积分、自动接单）与 05 的运行配置组合。服务端额外做动态校验 `AgentConfigValidator`：字典存在性、模型在 `ModelCatalog` 可用、工具启用、模型 `supportsTools=false` 时工具列表必须为空、`maxOutputTokens <= 模型上限`、`autoAccept` 仅 public。返回字段路径数组。
  - 涉及文件：`packages/contracts/src/agents.ts`、`apps/api/src/agents/agent-config.validator.ts`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`agents-schema.spec.ts`、`agent-config.validator.spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 草稿与发布服务（关联 REQ-002、REQ-003、REQ-004）
  - 实现方案：`AgentsService`：create/update/copy/delete/listMine/getDetail；`publish(agentId, user)` 事务内：锁 Agent 行 → 检查无 PENDING_REVIEW 版本 → 完整校验 → `version = max+1` → 插入 AgentVersion（public: PENDING_REVIEW；private: APPROVED 并更新 publishedVersionId、status=PUBLISHED）→ 插入 AgentToolGrant → 更新 status（首次 public 提交且无已发布版本时为 IN_REVIEW）。`AgentReviewService.approve/reject`（供 13 调用）写审计日志。`disable/enable`：保存 `statusBeforeDisable`；管理员下架设置 `disabledByAdmin=true`，此时 owner enable 返回 403。删除前检查版本数为 0 且 07 建表后检查 Run 数为 0（07 TASK 中补充该检查，本目录先检查版本）。所有按 ID 的操作用 `assertOwned`。
  - 涉及文件：`apps/api/src/agents/{agents.module.ts,agents.controller.ts,agents.service.ts,agent-review.service.ts}`（新增）。
  - 接口与数据变化：`GET/POST /agents`、`GET/PATCH/DELETE /agents/:id`、`POST /agents/:id/{copy,publish,disable,enable}`、`GET /agents/:id/versions`、`GET /agent-dictionaries`。
  - 验证方式：`agents.int-spec.ts`（权限、草稿编辑不影响版本、复制、删除限制、发布两种可见性、并发重复提交只产生一个版本）、`agent-review.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 可运行判定（关联 REQ-005）
  - 实现方案：`packages/database/src/repositories/agents.ts` 提供 `resolveRunnableVersion(prisma, {agentId, version?, userId, modelCatalog, isToolEnabled})`，api（创建任务）与 worker（执行前二次校验）共用，返回 `{ok:true, version, config, grants}` 或 `{ok:false, code}`。
  - 涉及文件：`packages/database/src/repositories/agents.ts`（新增）。
  - 接口与数据变化：仓储 API。
  - 验证方式：`runnable.int-spec.ts`（5 种拒绝情况 + 正常）。
  - 完成证据：待开发
- [ ] DES-005 字典与内置 Agent 种子（关联 REQ-006）
  - 实现方案：种子创建平台系统用户（`system@agent-studio.local`，状态 DISABLED 不可登录，角色 ADMIN 之外），以及分类/标签与 5 个内置 Agent（`isBuiltin=true`，PUBLIC，v1 APPROVED）。内置 Agent 的模型取配置项 `BUILTIN_AGENT_MODEL`（缺省取模型目录第一个可用模型；开发环境可为模拟模型）；Image Agent 授权 `image.generate`、`file.generate`，Writer 授权 `file.generate`。种子以固定 UUID upsert，保证幂等。
  - 涉及文件：`packages/database/prisma/seed.ts`（修改）、`packages/database/prisma/seed/builtin-agents.ts`（新增）。
  - 接口与数据变化：种子数据。
  - 验证方式：`seed.int-spec.ts`（两次执行数量不变，内置 Agent 可运行判定通过）。
  - 完成证据：待开发
- [ ] DES-006 前端页面（关联 REQ-007）
  - 实现方案：`/my/agents`：antd Table + 状态 Tag（文字 + 颜色）+ 操作 Popconfirm；`/my/agents/new` 与 `/my/agents/:id/edit`：表单分 Card 区块，RHF + `zodResolver(agentDraftSchema)`；模型下拉来自 `GET /models`（模拟模型显示“模拟”Tag）；工具多选来自 `GET /tools`；JSON Schema 用 `Input.TextArea` + 实时 JSON 解析提示；“提交发布”前调用完整 schema 校验并滚动到第一个错误；版本历史 Drawer；`useBlocker` 提示未保存。调试面板入口预留（07 接入）。
  - 涉及文件：`apps/web/src/features/agents/*`、`src/pages/{MyAgents,AgentEditor}.tsx`、`src/router.tsx`（修改）（其余新增）。
  - 接口与数据变化：无。
  - 验证方式：Playwright `e2e/agents.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 私有 Agent 免审、下架时进行中 Run 的处理、参考积分含义：同 requirements.md。
2. 删除 Agent 时的 Run 数量检查依赖 07 的 `runs` 表，由 [07 TASK-011](../07-job-execution/task.md) 补充。
