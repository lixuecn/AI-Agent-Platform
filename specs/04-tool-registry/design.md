# 04 工具注册中心与预置工具 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 代码位置：工具注册与适配器放 `packages/tools`（来源：PRD §7.4）。
- 工具定义字段：ID、版本、描述、输入/输出 Schema、权限、超时、调用成本（来源：PRD FR-06）。
- 权限检查在工具网关，不由模型决定；工具返回视为不可信数据（来源：PRD §10 Prompt Injection）。
- 副作用调用需幂等与核对（来源：PRD FR-06 验收、§10 副作用）。
- 表 `tools(id, name, version, schema_json, status)`（来源：PRD §8）。
- 可复用模块：01 的存储驱动 `packages/agent-runtime/src/storage/*`、contracts 错误码；03 的 `usage.ts`（`canSpend`、`recordUsage`、价格版本）。
- 测试命令：`pnpm test`（Vitest 单元 + 集成）（来源：01 DES-008）。

## 设计项

- [ ] DES-001 工具定义与注册中心（关联 REQ-001.01、REQ-001.02）
  - 实现方案：`packages/tools/src/types.ts` 定义 `ToolDefinition<I, O>`：元数据 + `input: ZodType<I>` + `output: ZodType<O>` + `execute(args, ctx): Promise<ToolResult<O>>`。`ToolRegistry`：`register(def)`（重复 id 抛错）、`get(id)`、`list()`、`toJsonSchema(def)`（`zod-to-json-schema`）。`createBuiltinRegistry(deps)` 注册三个预置工具。Prisma 模型 `Tool`：id、version、name、description、inputSchema Json、outputSchema Json、riskLevel、timeoutMs、hasSideEffects、enabled、updatedAt；主键 (id, version)。`syncToolsToDb(prisma, registry)` 在 api 启动和种子脚本中调用，upsert 时不更新 `enabled`。
  - 涉及文件：`packages/tools/src/{types.ts,registry.ts,sync.ts,index.ts}`、`packages/database/prisma/schema.prisma`（修改）、`packages/database/prisma/seed.ts`（修改）（其余新增）。
  - 接口与数据变化：新增 `tools` 表。
  - 验证方式：`registry.spec.ts`、`sync.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 工具网关（关联 REQ-002）
  - 实现方案：`ToolGateway.invoke(ctx, call)`，`ctx` 含 runId、nodeId、userId、`allowedToolIds: Set<string>`、`signal: AbortSignal`、`budget: {canSpend, recordUsage}`、`recorder: ToolCallRecorder`、`idempotency: {get(key), put(key, result)}`、`isToolEnabled(id)`。流程：`signal.aborted` → `RUN_CANCELLED`；启用与授权 → `TOOL_NOT_AUTHORIZED`；Zod 解析 → `TOOL_INVALID_ARGS`；`budget.canSpend(estimate)` → `BUDGET_EXCEEDED`；有副作用时以 `runId:nodeId:toolId:sha256(canonicalJSON(args))` 为键查幂等缓存；`recorder.started`；`AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutMs)])` 执行；输出校验与截断；`budget.recordUsage`（幂等键同调用键）；`recorder.succeeded/failed`。错误统一为 `ToolError{code, retryable}`：超时与供应商 5xx 可重试，授权/参数错误不可重试。参数摘要用 01 的脱敏工具并截断到 1 KB。
  - 涉及文件：`packages/tools/src/{gateway.ts,errors.ts,recorder.ts}`（新增）。
  - 接口与数据变化：包内 API；`ToolCallRecorder`、幂等存储接口由 07 实现。
  - 验证方式：`gateway.spec.ts`（未授权含 Prompt 注入用例、参数错误、超时、取消、幂等、预算不足、截断、回调顺序）。
  - 完成证据：待开发
- [ ] DES-003 预置工具（关联 REQ-003）
  - 实现方案：
    - DES-003.01 `file.generate`：依赖 `StorageDriver`；文件名用 `path.basename` 后替换非法字符；`Buffer.byteLength` 校验 1 MB；计算 sha256；key `artifacts/<yyyy>/<mm>/<uuid>`；返回 `ArtifactDescriptor`（contracts 新增类型）。
    - DES-003.02 `image.generate`：`ImageProvider` 接口；`OpenAICompatibleImageProvider`（`fetch` 调用 `${IMAGE_API_BASE_URL}/images/generations`，`response_format: b64_json`，Bearer `IMAGE_API_KEY`，只在服务端读取）；`MockImageProvider`（`pngjs` 生成纯色 PNG 并绘制“SIMULATED”像素文字，`simulated: true`）；`file-type` 校验图片魔数；成本单位 1 次。
    - DES-003.03 `platform.query`：注入 `PlatformQueryPort`（`listPublicAgents`、`getJobSummaryForUser`），本目录只交付端口接口与内存实现（测试用）；基于 Prisma 的真实实现依赖 06、07 的表，由 [07 TASK-010](../07-job-execution/task.md) 接入。
  - 涉及文件：`packages/tools/src/builtin/{file-generate.ts,image-generate.ts,platform-query.ts}`、`packages/tools/src/providers/{image-provider.ts,openai-compatible-image.ts,mock-image.ts}`、`packages/contracts/src/artifacts.ts`（新增）。
  - 接口与数据变化：环境变量 `IMAGE_PROVIDER=mock|openai-compatible`、`IMAGE_API_BASE_URL`、`IMAGE_API_KEY`、`IMAGE_MODEL`。
  - 验证方式：`file-generate.spec.ts`、`image-generate.spec.ts`（mock 与伪造 HTTP 返回非图片）、`platform-query.spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 工具查询接口（关联 REQ-001.03）
  - 实现方案：`ToolsModule`：启动时 `syncToolsToDb`；`GET /tools` 查询 enabled 工具，参考成本从当前价格版本读取。
  - 涉及文件：`apps/api/src/tools/{tools.module.ts,tools.controller.ts,tools.service.ts}`、`packages/contracts/src/tools.ts`（新增）。
  - 接口与数据变化：`GET /api/v1/tools`。
  - 验证方式：`tools.int-spec.ts`（禁用后不返回、需登录）。
  - 完成证据：待开发

## 待确认项

1. **PRD 之外的依赖**：zod-to-json-schema（由 Zod 生成 JSON Schema，供模型工具调用与前端展示）、pngjs（生成模拟图片，无原生依赖）、file-type（复用 02）。
2. `platform.query` 依赖 06/07 的表，本目录只交付接口与内存实现，真实查询由 [07 TASK-010](../07-job-execution/task.md) 接入。
3. 图片供应商：同 requirements.md 待确认项。
