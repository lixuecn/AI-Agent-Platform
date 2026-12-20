# 05 外部 Agent 协议契约与独立示例服务 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 契约包：`packages/contracts` 使用 Zod 4，`z.toJSONSchema(schema, { io: 'input' })` 导出 JSON Schema（来源：`packages/contracts/src/*`、04 实现）。
- 独立部署：provider 与平台独立维护、运行、凭据；示例目录结构与 Dockerfile 示意（来源：PRD §7.4、§9.1–9.3）。
- 运行时：Node.js 22（本机 v22.23，内置 `node:sqlite`）（来源：本机环境）。
- 图片模型适配参考：`packages/tools/src/providers/openai-compatible-image.ts` 的请求体与有界读取实现（来源：04 实现，可复制，不作为依赖）。
- 测试命令：`pnpm test`（Vitest）；示例服务自带 `npm test`（来源：根 `package.json`）。

## 设计项

- [x] DES-001 协议契约（关联 REQ-001）
  - 实现方案：`packages/contracts/src/agent-protocol.ts`：`PROTOCOL_VERSION`、`invocationRequestSchema`、`syncResultSchema`、`asyncAcceptedSchema`、`taskStatusSchema`（判别联合，状态枚举）、`protocolErrorSchema`、`protocolArtifactSchema`、`healthSchema`、`legacyMessagesRequestSchema`、`legacyMessagesResponseSchema`、`PROTOCOL_EXAMPLES`（PRD §8 示例）。脚本 `contracts:export-schemas` 输出 `packages/contracts/schemas/agent-protocol/*.json`，生成结果校验无 `$ref` 指向外部。
  - 涉及文件：`packages/contracts/src/agent-protocol.ts`、`packages/contracts/scripts/export-schemas.ts`（新增）、`packages/contracts/src/index.ts`（修改）。
  - 接口与数据变化：契约包新增导出。
  - 验证方式：`agent-protocol.spec.ts`（PRD 示例通过、非法状态/缺字段/非 https 被拒）。
  - 完成证据：已完成。`packages/contracts/src/agent-protocol.ts` 用 Zod 定义请求、同步结果、异步受理、失败、任务状态、健康与 legacy 结构，内含 PRD §8 示例；`scripts/export-schemas.ts` 生成 `schemas/agent-protocol/*.schema.json`（9 个，无外部 `$ref`）。`agent-protocol.spec.ts` 15 项通过，其中一项校验磁盘上的 JSON 与生成结果一致。
- [x] DES-002 示例服务骨架、认证与健康（关联 REQ-002）
  - 实现方案：`agent-provider-service/`（独立 `package.json` 与 `package-lock.json`，不加入 pnpm workspace），Node 原生 `http` 或 Fastify；`src/server.mjs`、`src/auth/bearer.mjs`（`crypto.timingSafeEqual`）、`src/routes/*`、`src/model-adapters/*`、`src/jobs/*`、`src/artifacts/*`；日志脱敏 Authorization。契约校验使用从 DES-001 导出的 JSON Schema 文件（复制到 `agent-provider-service/schemas/`）+ Ajv。
  - 涉及文件：`agent-provider-service/**`（新增）。
  - 接口与数据变化：独立服务接口见 requirements.md。
  - 验证方式：`agent-provider-service/test/auth.test.mjs`。
  - 完成证据：已完成。**与原方案的偏差**：服务零运行时依赖（Node 原生 `http` 加 `node:sqlite`），没有使用 Fastify 和 Ajv；请求校验在 `src/validate.mjs` 中手写，也没有复制 JSON Schema 到服务内。理由：示例服务要求独立、易审计、`npm ci` 无需下载依赖；协议一致性由契约测试工具对接口做外部校验。Bearer 比较 SHA-256 摘要并使用 `timingSafeEqual`；日志脱敏凭据。`auth.test.mjs` 9 项通过。
- [x] DES-003 三种能力与 mock/live 适配（关联 REQ-003）
  - 实现方案：`model-adapters/text.mjs`（OpenAI 兼容 chat completions）、`model-adapters/image.mjs`（OpenAI 兼容 images）、`model-adapters/mock.mjs`（确定性输出，图片用最小 PNG）；路由 copywriter（同步）、code（同步）、image（异步：写入任务表后立即 202，进程内队列执行，结果写文件与任务表）、legacy `/api/copywriter`。图片下载地址 `/artifacts/:id?sig=` 使用 HMAC 短期签名。
  - 涉及文件：`agent-provider-service/src/{routes,model-adapters,artifacts}/*`。
  - 接口与数据变化：无平台侧变化。
  - 验证方式：`agent-provider-service/test/capabilities.test.mjs`（mock 模式）。
  - 完成证据：实现已完成。copywriter、code 为同步，image 为异步；mock 输出确定；live 使用 OpenAI 兼容接口。图片 URL 下载要求主机在白名单内并经过安全下载，生成结果经 `image-validate.mjs` 校验结构。新增 `paid` 阶段，防止重复付费生成。`capabilities.test.mjs` 9 项、`review-r1` 11 项、`review-r2` 9 项通过，live 用本地模拟服务验证。**AT-04 真实模型调用未执行**（没有 Key），见 task.md TASK-003。
- [x] DES-004 幂等与持久化（关联 REQ-004）
  - 实现方案：`node:sqlite` 文件库 `DATA_DIR/provider.db`：`invocations(idempotency_key PK, invocation_id UNIQUE, input_digest, capability, status, external_task_id, result_json, created_at)`；`reserveOrRead(key, invocationId, input)` 在事务内插入或读取，摘要不同返回冲突；启动时把遗留 RUNNING 的异步任务重新入执行队列或标 FAILED（可重试）；每日清理 7 天前记录。
  - 涉及文件：`agent-provider-service/src/jobs/{store.mjs,runner.mjs}`。
  - 接口与数据变化：无。
  - 验证方式：`agent-provider-service/test/idempotency.test.mjs`（含重启后查询）。
  - 完成证据：已完成。SQLite `invocations` 表以 `invocationId` 为主键，保存输入摘要、状态、`attempt` 与 `paid` 列（**新增列，原设计没有**），所有写入都按 `attempt` 加非终态条件执行。数据库写入失败时进入待写队列，每 2 秒补写；重启后恢复执行；清理只删除终态记录。`idempotency.test.mjs` 8 项通过，故障注入用例见 `review-r1` / `review-r2`。
- [ ] DES-005 部署交付（关联 REQ-005）
  - 实现方案：Dockerfile（`node:22-alpine`、`npm ci --omit=dev`、`USER node`、`EXPOSE 3005`、`DATA_DIR` 挂载卷）、`.dockerignore`、`.gitignore`、`.env.example`、`README.md`；`infra/docker-compose.yml`（开发编排）增加可选 `provider` 服务（profile `provider`）。
  - 涉及文件：`agent-provider-service/{Dockerfile,.dockerignore,.gitignore,.env.example,README.md}`、`infra/docker-compose.yml`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`docker build` 与容器健康检查（记录命令输出）。
  - 完成证据：**未完成，被阻塞**。Dockerfile、`.dockerignore`、`.env.example`、README 以及 Compose 的 `provider` 服务已完成。本机没有 Docker，`docker build` 与容器健康检查未运行。在干净目录按 Dockerfile 步骤运行：HEALTHCHECK 退出码 0，契约测试 11/11 通过。详见 task.md TASK-005。
- [x] DES-006 契约测试工具（关联 REQ-006）
  - 实现方案：`packages/contracts` 外新增 `tools/provider-contract/`（或 `apps/api/src/cli/provider-contract.ts`）实现逐项检查，核心检查函数放在 `packages/agent-gateway`（09）可复用的位置前，先以独立模块实现并在 09 中复用；根脚本 `provider:contract`。
  - 涉及文件：`scripts/provider-contract.ts`（新增）、根 `package.json`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`provider-contract.spec.ts`（对示例服务通过、对桩服务报告失败项）。
  - 完成证据：已完成。**与原方案的偏差**：检查逻辑在 `packages/contracts/src/provider-contract.ts` 中导出为 `runProviderContract`，便于平台注册 Agent 时（07 目录）直接复用；`scripts/provider-contract.ts` 只做命令行包装，通过根命令 `pnpm provider:contract` 运行，凭据推荐用 `PROVIDER_TOKEN` 环境变量传入。共 11 项检查。`provider-contract.spec.ts` 6 项通过。

## 待确认项

1. 见 requirements.md 待确认项。
2. 示例服务是否加入 pnpm workspace：假设不加入，以保证可独立拷出部署（PRD §7.4“provider 可单独仓库部署”）。
