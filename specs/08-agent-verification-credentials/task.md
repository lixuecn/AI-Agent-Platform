# 08 服务归属验证与凭据管理 — 任务

前置目录：[07-agent-registry](../07-agent-registry/task.md)（TASK-001）。

- [x] TASK-001 凭据信封加密、存储、撤销与网关解密接口
  - 关联：REQ-002、REQ-003、REQ-004；DES-002
  - 前置依赖：[07 TASK-001](../07-agent-registry/task.md)
  - 验证：`credentials.int-spec.ts`。
  - 改动：`packages/database/prisma/schema.prisma`、迁移 `20261220092935_verification_credentials`、`packages/database/src/repositories/{credentials,registry}.ts`、`apps/api/src/credentials/*`、`apps/api/src/config/env.ts`、`.env.example`、`turbo.json`、`packages/contracts/src/{verification,registry,errors}.ts`。
  - 结果：database `credentials.int-spec.ts` 15 项、api `credentials.int-spec.ts` 9 项、`env.spec.ts` 通过（2026-12-20）。
  - 延后：REQ-003 队列载荷快照、REQ-004 网关请求快照在 [09](../09-agent-gateway/task.md) / [13](../13-job-dispatch/task.md) 接入网关与队列时补测（网关尚未开发）。
- [x] TASK-002 域名归属验证
  - 关联：REQ-001；DES-001
  - 前置依赖：[07 TASK-001](../07-agent-registry/task.md)；HTTP 方式原依赖 09 TASK-001，现复用 tools `safeHttpsGet`（见 design.md 差异 1）
  - 验证：`verification.int-spec.ts`。
  - 改动：`apps/api/src/verification/*`、`packages/tools/src/index.ts`、`apps/api/src/registry/{publish.ports,platform-prerequisites,registry.service,registry.module,registry.controller}.ts`；07 `endpointChangedAt` 移除、`OWNERSHIP_EXPIRED`（用户决定按主机判定，requirements 待确认项 4）。
  - 结果：`verification.int-spec.ts` 9 项、`ownership-probe.spec.ts` 4 项、`registry-lifecycle.int-spec.ts` 通过。
- [x] TASK-003 服务配置页的验证与凭据分区
  - 关联：REQ-005；DES-003
  - 前置依赖：TASK-001、TASK-002；[07 TASK-005](../07-agent-registry/task.md)
  - 验证：`e2e/developer-verify.spec.ts`。
  - 改动：`apps/web/src/pages/developer/agents/{AccessPanel,AgentSettings}.tsx`、`apps/web/src/features/registry/api.ts`、`apps/web/e2e/{developer-verify.spec,verification-stub,helpers,developer-agents.spec}.ts`、`apps/web/playwright.config.ts`。
  - 结果：web 单测 36 项（含 `credential-save.spec.tsx`、`access-panel.spec.tsx`）、`pnpm test:e2e` 33/33 通过。

全量验证（2026-12-20）：`pnpm typecheck && pnpm lint` 12/12；`pnpm test` 全部通过（contracts 47、database 87、api 194、web 36、tools 136、worker 4、agent-runtime 11）；`pnpm test:e2e` 33/33。Codex：首轮 CR + 2 轮回归，所有发现均已修复并有测试；第 2 轮修复未再经 Codex 复核（已达 2 轮上限）。
