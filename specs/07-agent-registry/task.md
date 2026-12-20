# 07 Agent Registry：注册、版本与发布 — 任务

前置目录：[05-agent-provider-service](../05-agent-provider-service/task.md)（TASK-001）、[06-developer-center](../06-developer-center/task.md)。

- [x] TASK-001 数据模型、冻结约束与能力字典种子
  - 关联：REQ-001、REQ-004；DES-001
  - 前置依赖：[06 TASK-001](../06-developer-center/task.md)
  - 验证：`registry-constraints.int-spec.ts`。
  - 结果：`registry-constraints.int-spec.ts` 8 项通过。改动：`packages/database/prisma/schema.prisma`、迁移 `20261220082244_registry` 与 `20261220120000_registry_hardening`、`packages/database/src/repositories/registry.ts`（`seedCapabilities`）、`prisma/seed.ts`、`test/registry-fixtures.ts`。
- [x] TASK-002 草稿 Schema 与受限 JSON Schema 校验
  - 关联：REQ-002；DES-002
  - 前置依赖：[05 TASK-001](../05-agent-provider-service/task.md)（可与 TASK-001 并行）
  - 验证：`agent-draft.spec.ts`、`schema-guard.spec.ts`。
  - 结果：`agent-draft.spec.ts` 11 项、`schema-guard.spec.ts` 9 项、`schema-compile.spec.ts` 3 项通过。改动：`packages/contracts/src/{registry,errors,index}.ts`、`apps/api/src/registry/schema-compile.ts`、`apps/api/src/config/env.ts`（`AGENT_ALLOW_INSECURE_ENDPOINTS`，生产环境拒绝开启）、`.env.example`、`turbo.json`、`apps/api/package.json`（ajv）。
- [x] TASK-003 状态机、提交审核、审核/驳回、暂停/恢复/禁用
  - 关联：REQ-003、REQ-004、REQ-005；DES-003
  - 前置依赖：TASK-001、TASK-002；价格版本生成依赖 [11 TASK-001](../11-pricing-rewards/task.md)（未完成时以端口桩实现，11 完成后接入并补测）
  - 验证：`registry-lifecycle.int-spec.ts`。
  - 结果：`registry-lifecycle.int-spec.ts` 15 项通过。改动：`apps/api/src/registry/{registry.service,transitions,publish.ports,registry.module}.ts`、`apps/api/src/app.module.ts`。价格版本：11 未完成，`priceVersionId` 暂为空，价格冻结在版本列中；11 完成后接入并补测（保持本任务对 11 的依赖说明）。08/09 的前置条件以 `PublishPrerequisites` 端口实现，默认“未满足”，测试中替换。
- [x] TASK-004 可执行判定
  - 关联：REQ-006；DES-004
  - 前置依赖：TASK-001
  - 验证：`executable-version.int-spec.ts`。
  - 结果：`executable-version.int-spec.ts` 4 项通过（覆盖全部原因码、指定版本、公开转私有后指定旧版本）。改动：`packages/database/src/repositories/registry.ts`。
- [x] TASK-005 开发者接口与页面
  - 关联：REQ-002.04、REQ-007；DES-005
  - 前置依赖：TASK-003
  - 验证：`registry-api.int-spec.ts`、`e2e/developer-agents.spec.ts`。
  - 结果：`registry-api.int-spec.ts` 8 项、`agent-draft-form.spec.ts` 3 项、`e2e/developer-agents.spec.ts` 5 项通过。改动：`apps/api/src/registry/registry.controller.ts`、`apps/web/src/features/registry/{api.ts,labels.tsx}`、`apps/web/src/pages/developer/agents/{AgentList,RegisterAgent,AgentSettings,AgentDraftForm}.tsx`、`apps/web/src/{navigation.ts,router.tsx,styles.css}`、`DeveloperCenter.tsx`、`test/navigation.spec.ts`、`e2e/developer.spec.ts`。

## 验收记录（2026-12-20）

- 全量：`pnpm typecheck` 12/12、`pnpm lint` 12/12、`pnpm test` 全部通过（contracts 47、database 73、api 171、web 32、tools 136、worker 4、agent-runtime 11 + 8 跳过）、`pnpm test:e2e` 32/32。
- Codex CR：首轮 12 项，全部确认并修复：
  - 审核与 PATCH 交错；
  - 模板主机占位符；
  - 指定旧版本绕过私有；
  - 版本子表追加；
  - 开发者可写 `credentialRef`；
  - 悬空 `$ref`；
  - 私网/IP 地址；
  - 凭据查询键名；
  - 审核轮次；
  - 未保存提交与冲突丢失；
  - 清空字段被忽略；
  - 并发审核测试。
- 第 1 轮回归：5 项，全部确认并修复：
  - 无标签草稿保存后不可发布；
  - JSON Pointer `%2F` 解码顺序；
  - 携带未来版本号的 PATCH 丢失更新；
  - 迁移升级回填；
  - Endpoint 封存测试缺口。
- 第 2 轮回归：2 项，全部确认并修复：
  - Ajv 元 Schema 编译检查；
  - 审核队列排除禁用并分页。
- 已达 2 轮上限。第 2 轮的修复由 Claude 自行验证：新增反例测试，全量测试与 E2E 通过；未再请 Codex 复核。
- 未完成项与后续依赖：
  - 08 归属验证与凭据、09 接口测试接入 `PublishPrerequisites`；
  - 10 健康状态接入 `healthOf`；
  - 11 价格版本；
  - 18 审核界面。
