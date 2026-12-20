# 04 工具注册中心与预置工具 — 任务

前置目录：[01-project-skeleton](../01-project-skeleton/task.md)、[03-credits](../03-credits/task.md)（TASK-003 完成）。

- [x] TASK-001 工具定义类型、注册中心与 tools 表
  - 关联：REQ-001.01、REQ-001.02；DES-001
  - 前置依赖：[01 TASK-002](../01-project-skeleton/task.md)、[01 TASK-003](../01-project-skeleton/task.md)
  - 验证：`registry.spec.ts`、`sync.int-spec.ts`。
  - 结果：8 + 4 项通过；根 `pnpm db:seed` 同步 3 个内置工具。改动：`packages/tools/src/{types,registry,sync,seed-sync,index}.ts`、`scripts/sync-tools.ts`、schema + 迁移 `20261219114521_tools`、`prisma/seed.ts`、根 `package.json`。
- [x] TASK-002 工具网关
  - 关联：REQ-002；DES-002
  - 前置依赖：TASK-001；[03 TASK-003](../03-credits/task.md)（预算接口签名）
  - 验证：`gateway.spec.ts`。
  - 结果：46 项通过。改动：`packages/tools/src/{gateway,errors,recorder}.ts`、`packages/contracts/src/{tools,redact}.ts`。
  - 重开（2026-12-19）：新增执行检查点与付费状态跟踪（`markPaid`、`side_effect_failed`）、`retry.ts`；`reopen-cr.spec.ts` 覆盖，见“重开记录”。
- [x] TASK-003 预置工具
  - 关联：REQ-003；DES-003
  - 子任务：
    - [x] TASK-003.01 `file.generate`（DES-003.01）
    - [x] TASK-003.02 图片供应商适配器与 `image.generate`（DES-003.02）
    - [x] TASK-003.03 `platform.query` 接口与内存实现（DES-003.03）
  - 前置依赖：TASK-001；[01 TASK-006](../01-project-skeleton/task.md)。三个子任务文件不重叠，可并行
  - 验证：`builtin.spec.ts`（三个工具合并在一个测试文件）。
  - 结果：35 项通过。改动：`packages/tools/src/builtin/*`、`artifact-store.ts`、`providers/*`、`packages/contracts/src/artifacts.ts`；新增依赖 `sharp`（用户确认）。
  - 重开（2026-12-19）：`image.generate` 检查点复用与存储重试；新增 `providers/safe-download.ts`、下载白名单 `IMAGE_DOWNLOAD_HOSTS`。
- [x] TASK-004 `GET /tools` 接口与启动同步
  - 关联：REQ-001.03；DES-004
  - 前置依赖：TASK-001；[02 TASK-004](../02-auth-account/task.md)
  - 验证：`tools.int-spec.ts`。
  - 结果：6 项通过。改动：`apps/api/src/tools/*`、`app.module.ts`、`config/env.ts`、`turbo.json`、`.env.example`。
  - 重开（2026-12-19）：三个命令行入口先解析参数；种子价格补齐改在价格版本锁内完成（`seed-cli.spec.ts` 9 项、`seed.int-spec.ts` 新增并发用例）。

## 重开记录（2026-12-19）

Codex 全工作区对抗审查发现 4 个高优先级问题，经核实全部成立，重开 TASK-002、TASK-003、TASK-004：
1. 工具同步命令与根 `db:seed` 不解析参数，`--help` 也会写数据库（TASK-004）。
2. 图片生成成功后存储写入失败，网关释放占用，重试会再次调用付费图片接口，首次成本无记录（TASK-002、TASK-003）。
3. 图片 URL 下载只校验 https 前缀、自动跟随重定向、不校验解析地址，可被引向内网（TASK-003）。
4. 种子补齐价格与价格发布并发时，可能以旧价格生成更高版本，使计划价格永不生效（TASK-004，涉及 03 的 `createPriceVersion`）。

### 修复

1. **命令行不写库**：`packages/tools/scripts/sync-tools.ts`、`packages/database/prisma/seed.ts` 先解析参数，`--help`/`-h` 打印用法退出 0，未知参数退出 2，之后才加载配置、连接数据库（工具同步改为动态导入）。根 `db:seed` 改为 `scripts/db-seed.mjs`（新增），统一解析参数后依次执行两步。
2. **已付费结果不重复生成**：
   - 网关为带幂等键的调用提供执行检查点（`ToolExecContext.checkpoint`）。`ToolIdempotencyStore` 新增 `saveCheckpoint`/`loadCheckpoint`：完成时清除，释放时保留，保存需持有占用令牌。检查点读取故障抛出可重试错误，不当作未命中。
   - `image.generate` 优先复用检查点中的图片和首次生成的供应商与模型（计费身份不随 Worker 配置变化）。否则先生成并校验，再保存检查点，然后写入存储（调用内最多 3 次，退避 200/800 ms，响应中止）。
   - 新增 `ToolExecContext.markPaid` 与 `ImageRequest.onPaid`：生成接口返回 2xx 即视为已付费。之后无论失败、超时还是取消，只要没有可复用的检查点，网关就把错误改为不可自动重试，并以新结算结局 `side_effect_failed` 上报成本供对账，不向用户计费。前台失败与后台结算都适用。
3. **SSRF**：新增 `providers/safe-download.ts`：
   - 仅允许 https，拒绝带用户名或密码的地址。
   - 解析出的全部地址必须是公网地址：拒绝私有、回环、链路本地、CGNAT、保留、组播、NAT64、IPv4 映射等地址，IPv4 与 IPv6 分表校验。
   - 连接固定到已校验的地址，防 DNS 重绑定；TLS 仍按原主机名校验证书。
   - 不跟随重定向，3xx 一律拒绝。

   主机必须在 `IMAGE_DOWNLOAD_HOSTS` 白名单中（精确匹配，或 `.example.com` 匹配子域名），白名单为空时只接受 b64_json。下载始终走安全路径，注入 `fetchImpl` 只影响生成请求。下载的短暂故障在调用内重试（`retry.ts`）。
4. **价格竞态**：`packages/database/src/repositories/usage.ts` 新增 `withPriceVersionLock`（`pg_advisory_xact_lock`）。`createPriceVersion` 在锁内分配版本号；种子的“读取当前与计划版本 → 补齐”整段在同一把锁内完成。

### 测试

- 新增 `packages/tools/test/reopen-cr.spec.ts` 43 项：
  - 存储短暂故障在调用内恢复；重试耗尽后再次调用复用检查点，供应商只调用一次。
  - 检查点保存失败时不可自动重试，并上报成本；检查点读取故障不重新生成；完成后清除检查点。
  - URL 下载持续失败：调用内重试 3 次后上报成本。
  - 下载期间超时或取消：返回不可自动重试的错误，后台上报成本。生成前超时仍可重试。
  - 生成接口 2xx 后正文中断时上报成本；跨模型恢复按原模型记账。
  - 地址黑名单（含 IPv4 映射与 NAT64）、白名单匹配、不安全 URL、混合解析结果、白名单主机解析到云元数据地址、重定向拒绝、只注入 `fetchImpl` 仍走安全路径。
  - 本地 HTTPS 服务验证连接固定与证书主机名校验，测试运行时用 openssl 生成自签证书，没有 openssl 时跳过。
- 新增 `packages/database/test/seed-cli.spec.ts` 9 项：三个入口的 `--help`、`-h`、未知参数，使用不可达的 `DATABASE_URL`，退出码证明没有连接。
- `seed.int-spec.ts` 新增 1 项：价格发布持锁期间种子阻塞，提交后跳过补齐。删除锁后该用例失败（变异验证）。
- 调整原有用例，均是行为有意变化：
  - gateway.spec「生成期间取消」改为重试复用图片，供应商调用 1 次。
  - builtin.spec 的下载用例改为注入 `downloadImpl` 并配置白名单。
  - builtin.spec 中下载 429、下载中断、2xx 后正文中断改为不可自动重试。
- 结果：`pnpm typecheck` 12/12、`pnpm lint` 12/12；`pnpm test` 全部通过，其中 tools 136、database 61、api 125、web 24、contracts 6、worker 4、agent-runtime 11（另有 8 项 S3 跳过）；`pnpm test:e2e` 15/15。
- 变异验证：网关忽略付费状态时 7 项失败。

### Codex 回归

- **第 1 轮：需处理，5 项全部成立并修复。**
  - 检查点读取故障被当作未命中。
  - 检查点与存储都失败后仍可自动重试。
  - 下载失败会重放生成。
  - 注入 `fetchImpl` 会绕过安全下载。
  - turbo `globalEnv` 缺少 `IMAGE_DOWNLOAD_HOSTS`。
- **第 2 轮：需处理，3 项全部成立并修复。**
  - 下载超时绕过不可重试保护并丢失成本。
  - 生成 2xx 后正文中断仍会自动重新生成。
  - 检查点未保存计费身份。

  修复方式是把成本跟踪从错误对象移到网关（`markPaid` 加检查点状态），覆盖超时与取消路径。同时确认 CLI 与价格锁两部分没有回归。
- 回归已达 2 轮上限。第 2 轮的修复只由 Claude 本机全量测试和变异验证确认，没有第 3 轮 Codex 复核。

### 明确的取舍

- 已付费且无法复用时，错误为不可自动重试，但同键人工重跑仍会重新生成。运行时只自动重试 retryable 错误；人工重跑是用户的新决定，因此占用不改为终态。
- 超时发生在“已付费”标记之前、而供应商不响应中止并在超时后才返回时，前台已返回可重试错误。之后如果检查点保存成功，重试会复用图片；如果保存失败，后台会上报 `side_effect_failed`。
- 本条修订了下方验收记录中的“已明确的策略”：取消后供应商已返回的图片会存入检查点，重试时复用，不再重新生成。
- `InMemoryIdempotencyStore` 的检查点只在进程内有效。持久化存储（含检查点与 `side_effect_failed` 对账）由 [28 DES-003](../28-hosted-agents/design.md) 实现。

## 验收记录（2026-12-19）

- **自动化测试**：`pnpm typecheck` 12/12、`pnpm lint` 12/12、`pnpm test` 313 通过 / 8 跳过（S3 未配置的存储契约测试），其中 tools 93、api 125；`pnpm test:e2e` 15/15（Claude 本机运行，Codex 沙箱无法启动 Chromium）。
- **Codex 结论**：第 3 轮回归“最终验收结论：通过”（第 3 轮为用户批准的追加轮）。
- **CR 与回归记录**：
  - 首轮 CR：8 项，全部修复。
  - 独立测试：2 个 P1、6 个 P2、3 个 P3。除 P3-03 外全部修复；P2-05（种子同步）在第 2 轮改为根目录 `db:seed` 串联后确认修复。
  - 回归第 1 轮（不通过）：R1-01～R1-07（租约接管、前置检查期间取消、图片校验、后台结算、依赖异常、测试名不符、供应商错误分类），第 2 轮复核后全部修复。
  - 回归第 2 轮（不通过）：阻塞项 R2 P2-01（结构合法但不可解码的图片），用户确认引入 `sharp` 完整解码后修复；R2 P2-02/P2-03/P3-01/P3-02 已修复。
  - 回归第 3 轮（通过）：新增非阻塞 R3 P2-01（心跳续租同步抛错可能逃逸定时器）已修复并补测试；R3 P3-01（文档状态陈旧）已随本次归档更新。这两项修复发生在第 3 轮之后，由 Claude 本机全量测试验证。
- **不修复项**：P3-03 `enabled` 不进入代码定义：启用状态由数据库管理（管理员控制、同步不覆盖），Codex 已接受为非阻塞设计偏差。
- **已明确的策略**：图片已生成但运行取消、产物未写入时，不向用户计费，供应商成本由平台承担；超时后重试会重新生成。
- **留给后续目录**：持久化 `ToolIdempotencyStore`（含 renew 与检查点）、`ToolCallRecorder.settlement`（billing_failed / store_and_billing_failed 以同一 usageKey 重试记账，side_effect_failed 记录平台成本）由工具网关的使用方 [28 DES-003](../28-hosted-agents/design.md) 实现（2026-12-19 目录重排后更正，原写 13）；`platform.query` 的 Prisma 实现随 PRD FR-19 接入（见 DES-003.03）。
