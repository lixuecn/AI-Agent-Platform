# 04 工具注册中心与预置工具 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 代码位置：工具注册与适配器放 `packages/tools`（来源：PRD §7.4）。
- 工具定义字段：ID、版本、描述、输入/输出 Schema、权限、超时、调用成本（来源：PRD FR-19）。
- 权限检查在工具网关，不由模型决定；工具返回视为不可信数据（来源：PRD §12 Prompt Injection）。
- 副作用调用需幂等与核对（来源：PRD FR-19 验收、§12 副作用）。
- 表 `tools(id, name, version, schema_json, status)`（来源：PRD §10）。
- 可复用模块：01 的存储驱动 `packages/agent-runtime/src/storage/*`、contracts 错误码；03 的 `usage.ts`（`canSpend`、`recordUsage`、价格版本）。
- 测试命令：`pnpm test`（Vitest 单元 + 集成）（来源：01 DES-008）。

## 设计项

- [x] DES-001 工具定义与注册中心（关联 REQ-001.01、REQ-001.02）
  - 实现方案：`packages/tools/src/types.ts` 定义 `ToolDefinition<I, O>`：元数据（id、version、name、description、riskLevel、timeoutMs ≤ 120s、hasSideEffects）+ `input`/`output` Zod Schema + `usage(args)` + 可选 `summarizeArgs` + `execute(args, ctx)`。`ToolRegistry`：`register(def)`（重复 id 或元数据不合法抛错，ID 限定两段 `a.b`）、`get(id)`、`list()`；`toJsonSchema(def)` 使用 Zod 4 自带的 `z.toJSONSchema`。`createBuiltinRegistry(deps)` 注册三个预置工具。Prisma 模型 `Tool`：主键 (id, version)，含 inputSchema/outputSchema Json、riskLevel、timeoutMs、hasSideEffects、enabled。`syncToolsToDb(prisma, registry)` 在 api 启动和种子脚本中调用：upsert 不更新 `enabled`，HIGH 风险工具首次同步默认禁用。种子侧由 `syncBuiltinTools` 提供，根 `pnpm db:seed` 串联调用。
  - 涉及文件：`packages/tools/src/{types.ts,registry.ts,sync.ts,seed-sync.ts,index.ts}`、`packages/tools/scripts/sync-tools.ts`（新增）；`packages/database/prisma/schema.prisma`、迁移 `20261219114521_tools`、`packages/database/prisma/seed.ts`（修改，补齐工具示例价格）；根 `package.json` 的 `db:seed`（修改：先执行 database 种子，再执行 tools 的 `db:sync-tools`，避免 tools↔database 循环依赖）。
  - 接口与数据变化：新增 `tools` 表。
  - 验证方式：`packages/tools/test/registry.spec.ts`、`packages/tools/test/sync.int-spec.ts`。
  - 完成证据：registry.spec 8 项、sync.int-spec 4 项通过（含同步幂等、禁用保留、HIGH 默认禁用、种子侧同步）；本机执行根 `pnpm db:seed` 输出 `synced 3 tool definitions`。偏差：`enabled` 不进入代码定义，由数据库管理（Codex 已接受）。
- [x] DES-002 工具网关（关联 REQ-002）
  - 实现方案：`ToolGateway.invoke(ctx, call)`，`ctx` 含 runId、nodeId、userId、`allowedToolIds`、`signal`、`isToolEnabled`、`isUserActive`、`budget: {canSpend, recordUsage}`、`recorder: ToolCallRecorder`、`idempotency: ToolIdempotencyStore`。流程：取消 → 授权（注册中心、授权集合、启用、用户状态）→ Zod 解析 → 有副作用时以 `runId:nodeId:toolId:sha256(canonicalJSON(args))` 原子占用幂等键（带所有权令牌与租约；已完成则重放并以同一键补记账）→ 预算 → `recorder.started` → 续租确认所有权 → 再次检查取消 → 执行（`AbortSignal.any([取消, 超时, 失去所有权])`，执行期间心跳续租）→ 输出校验 → 保存结果与用量 → 记账 → 按 UTF-8 字节截断到 32 KB 并标记不可信。依赖的基础设施异常统一返回可重试 `TOOL_EXECUTION_FAILED`；预算拒绝（false 或 BUDGET_EXCEEDED/INSUFFICIENT_CREDITS/PRICE_NOT_CONFIGURED）返回 `BUDGET_EXCEEDED`。中止后底层仍在运行时保留占用，后台结算，结局经可选 `recorder.settlement` 上报（completed / released / release_failed / billing_failed / store_failed / store_and_billing_failed / ownership_lost / side_effect_failed），恢复契约见 `recorder.ts`。执行检查点与付费跟踪（04 重开）：带幂等键的调用提供 `checkpoint`（load/save，读取故障抛可重试错误）；工具经 `markPaid` 报告外部付费已完成，此后失败、超时或取消且无可复用检查点时，错误改为不可自动重试并上报 `side_effect_failed`（成本对账，不向用户计费）。参数摘要：工具提供只含元数据的摘要，否则字符串只记长度，再按键名脱敏，截断到 1 KB。
  - 涉及文件：`packages/tools/src/{gateway.ts,errors.ts,recorder.ts}`（新增）；`packages/contracts/src/{tools.ts,redact.ts}`（新增，redact 从 api 迁入）。
  - 接口与数据变化：包内 API；`ToolCallRecorder`、`ToolIdempotencyStore`（claim / renew / complete / release / saveCheckpoint / loadCheckpoint）、`ToolBudget` 由使用方 [28 DES-003](../28-hosted-agents/design.md) 实现（目录重排后更正，原写 13）。
  - 验证方式：`packages/tools/test/gateway.spec.ts`。
  - 完成证据：gateway.spec 46 项通过，覆盖未授权（含 Prompt 注入）、参数错误、超时、取消（含前置检查期间取消）、幂等（并发、重放补记账、租约接管、心跳续租与同步抛错）、预算、依赖故障、结算状态、截断、回调顺序与摘要脱敏。重开后 reopen-cr.spec 覆盖检查点复用、读取故障、付费后失败/超时/取消的不可重试与成本上报（见 task.md 重开记录）。
- [x] DES-003 预置工具（关联 REQ-003）
  - 实现方案：
    - DES-003.01 `file.generate`：依赖 `StorageDriver`；`sanitizeFilename` 处理文件名；允许 text/plain、markdown、json、csv 及代码类型（不含 HTML/XML）；`Buffer.byteLength` 校验 1 MB；计算 sha256；key `artifacts/<yyyy>/<mm>/<uuid>`；写入前检查中止；返回 `ArtifactDescriptor`（contracts 新增类型）。
    - DES-003.02 `image.generate`：`ImageProvider` 接口；`OpenAICompatibleImageProvider`（`fetch` 调用 `${IMAGE_API_BASE_URL}/images/generations`，按模型选择参数：GPT Image 不带 `response_format` 并映射尺寸，其他带 `b64_json`；Bearer `IMAGE_API_KEY` 只在服务端读取；响应与下载有界读取，上限 20 MiB；生成请求未返回 2xx 前，429 与 5xx、网络中断可重试；返回 2xx 后即调用 `onPaid`，此后的失败按已付费处理；URL 图片经 `safeHttpsGet` 下载：仅 https、`IMAGE_DOWNLOAD_HOSTS` 白名单、全部解析地址为公网、连接固定、拒绝重定向，短暂故障在调用内重试）；生成后先存检查点（含供应商与模型）再写存储，存储写入调用内重试，重试调用复用检查点不再生成；`MockImageProvider`（`node:zlib` 自行编码 PNG 并绘制“SIMULATED”像素文字，`simulated: true`）；`file-type` 识别类型，`validateImage` 做结构校验（尺寸 ≤ 8192、像素 ≤ 5000 万）后用 `sharp` 完整解码，无效图片不入库、不计费；成本单位 1 次。
    - DES-003.03 `platform.query`：注入 `PlatformQueryPort`（`listPublicAgents`、`getJobSummaryForUser`），本目录只交付端口接口与内存实现（测试用）；基于 Prisma 的真实实现依赖 28、13 的表，真实实现随 PRD FR-19（P2）启动时接入（见 [13](../13-job-dispatch/task.md)）。
  - 涉及文件：`packages/tools/src/builtin/{file-generate.ts,image-generate.ts,platform-query.ts,index.ts}`、`packages/tools/src/artifact-store.ts`、`packages/tools/src/providers/{image-provider.ts,openai-compatible-image.ts,mock-image.ts,png.ts,image-validate.ts,config.ts,safe-download.ts}`、`packages/tools/src/retry.ts`（重开新增）、`packages/contracts/src/artifacts.ts`（新增）。
  - 接口与数据变化：环境变量 `IMAGE_PROVIDER=mock|openai-compatible`、`IMAGE_API_BASE_URL`、`IMAGE_API_KEY`、`IMAGE_MODEL`、`IMAGE_DOWNLOAD_HOSTS`（逗号分隔下载白名单，空则只接受 b64_json）（`.env.example` 已补充，api `env.ts` 校验，turbo `globalEnv` 已加入）。
  - 验证方式：`packages/tools/test/builtin.spec.ts`（三个工具合并在一个文件）。
  - 完成证据：builtin.spec 35 项通过，覆盖文件生成与 sha256、大小与类型限制、mock 图片、非图片与损坏图片（含 Codex 三轮复现样本）、真实 JPEG/WebP 正例、供应商错误分类、超大图片、用户隔离查询。重开后 reopen-cr.spec 43 项通过（存储失败不重复生成、跨模型恢复记账、SSRF 地址与白名单、重定向、本地 HTTPS 连接固定）。
- [x] DES-004 工具查询接口（关联 REQ-001.03）
  - 实现方案：`ToolsModule`：启动时 `syncToolsToDb`；`GET /tools` 只返回 enabled 且为注册中心当前 (id, version) 的工具，参考积分按当前价格版本计算（未配置单价为 null）。
  - 涉及文件：`apps/api/src/tools/{tools.module.ts,tools.controller.ts,tools.service.ts}`（新增）、`apps/api/src/app.module.ts`、`apps/api/src/config/env.ts`（修改）、`packages/contracts/src/tools.ts`（新增）。
  - 接口与数据变化：`GET /api/v1/tools`。
  - 验证方式：`apps/api/test/tools.int-spec.ts`。
  - 完成证据：tools.int-spec 6 项通过（需登录、禁用后不返回、历史版本不返回、参考积分）；`pnpm test:e2e` 15/15 时 API 启动同步正常。重开后：工具同步、数据库种子与根 `db:seed`（`scripts/db-seed.mjs`）先解析参数，`--help` 不连接数据库（seed-cli.spec 9 项）；种子价格补齐与 `createPriceVersion` 在 `withPriceVersionLock` 内执行（seed.int-spec 并发用例）。

## 待确认项

1. **PRD 之外的依赖**：file-type（复用 02）。原计划的 zod-to-json-schema、pngjs 未引入：Zod 4 自带 `z.toJSONSchema`，模拟图片用 `node:zlib` 自行编码 PNG。
   - **sharp**（2026-12-19 用户确认引入）：完整解码供应商返回的 PNG/JPEG/WebP，验证图片可用。理由：仅靠结构校验总能构造出“结构合法但不可解码”的图片（Codex 第 2 轮复现），只有真正解码才可靠。sharp 基于 libvips，提供各平台预编译二进制（`@img/sharp-*`），无需本地编译；部署镜像需包含对应平台的二进制。
2. `platform.query` 依赖 28/13 的表，本目录只交付接口与内存实现，真实查询随 PRD FR-19（P2）启动时接入（见 [13](../13-job-dispatch/task.md)）。
3. 图片供应商：同 requirements.md 待确认项。
