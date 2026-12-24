# 14 实时事件、日志与成果交付 — 设计

## 技术背景

- Monorepo：pnpm 10 + Turborepo；后端 NestJS 12（ESM）、Prisma 7 + PostgreSQL 16、ioredis 6 + BullMQ 6；前端 React 19 + antd 6 + TanStack Query 5；跨端契约在 `packages/contracts`（来源：`AGENTS.md`「技术栈」）。
- 事件写入与序号：13 `runs.appendRunEvent` 在 `runs.last_event_seq` 上原子递增，与状态更新同事务写入 `run_events`；提交后 Worker/API 向 Redis 频道 `run:<id>` 发布最新序号（来源：`packages/database/src/repositories/runs.ts`、`apps/worker/src/queues/execution.ts`、`apps/api/src/jobs/jobs.service.ts`）。
- 产物描述：13 在调用成功时把服务方返回的 artifacts 存在 `node_runs.artifacts`，并写入 `artifact-ingest` Outbox（来源：`apps/worker/src/execution/finalize.ts`）。
- 下载与校验：09 `downloadArtifact`（受控出站、魔数识别、图片 sharp 完整解码、文本 UTF-8 与 HTML 检测）（来源：`packages/agent-gateway/src/artifacts/download.ts`）。
- 存储：01 存储驱动（本地 / S3 兼容），key 由 `generateKey('artifacts')` 生成 `artifacts/<yyyy>/<mm>/<uuid>`（来源：`packages/agent-runtime/src/storage/*`）。
- 本机没有 Docker；PostgreSQL 用 Postgres.app，Redis 从源码编译（来源：`AGENTS.md`「本机环境」）。
- 测试命令：`pnpm typecheck && pnpm lint`、`pnpm test`、`pnpm test:e2e`、`pnpm test:provider`（来源：`AGENTS.md`「常用命令」）。

## 与原设计的差异

1. **产物处理中不新增状态**：节点与 Run 保持原状态（RUNNING / WAITING_EXTERNAL），子状态“产物处理中”由“调用已成功且节点未终态”推导，快照字段 `NodeRunView.processingArtifacts`，并写事件 `node.artifacts_processing`。避免改动 13 的状态机与恢复器判定。
2. **调用成功与产物被拒分开记**：产物被拒时调用仍是 SUCCEEDED（服务方确实返回了结果，10 的指标按调用计），节点 FAILED（`ARTIFACT_REJECTED`）、Run 失败、冻结全部释放（不计费）。
3. **数量超限在调用收尾时直接判定**：超过 10 个（REQ-001.02）不写产物记录，直接按产物被拒处理。待确认项 3 中的“16”与 REQ-001.02 的“10”不一致，以 REQ-001.02 为准（`ARTIFACT_LIMITS.maxPerInvocation`）。
4. **入库按节点处理**：一个 `artifact-ingest` 任务按序处理该节点的全部 PENDING 产物；任一被拒，其余未处理的产物作废（`NODE_CLOSED`）、不再下载。网络类失败（连接、DNS、超时、中断、HTTP 429/5xx）计入产物的 `attempts`，未满 3 次时释放认领、抛出由队列退避重试；09 `ArtifactRejectedError` 增加 `retryable` 区分。每个产物先以条件更新认领（`attempts + 1`，条件为读到的 `attempts` 未变且无未过期租约 `lease_until`，租约 2 分钟；读到的次数已过期时重新读取再认领），数据库 CHECK 保证 `attempts ≤ 3`；并发的两个任务只有一个能下载。判定被拒也带认领版本做条件更新，已被另一方入库的产物不会被迟到的失败判为被拒。
5. **节点已结束则丢弃**：入库在 Run 行锁内复核节点仍在处理中，否则产物作废并删除已写入的对象（取消等）；条件更新输掉的一方同样删除自己写入的对象。恢复器补投长时间没有进展的入库：存在租约已过期且长时间未更新的 PENDING 产物，或节点已无 PENDING 产物却仍未结束（最后一个产物入库后、节点收尾前崩溃）。最后一个产物写 CLEAN 与节点、Run 收尾在同一事务内。Run 处于 CANCEL_REQUESTED 时立即停止入库，作废未处理产物并执行 13 的取消收尾。事务失败时按数据库是否引用该对象决定是否删除，避免孤儿对象。13 的 `closeOpenNodes`（`failRun`、`cancelRun` 共用）关闭节点时同事务作废其 PENDING 产物，恢复器等任何路径结束节点都不会遗留待处理产物。
6. **下载采用平台代理**：只提供平台代理读取（会话鉴权 + owner 校验），不发 S3 预签名链接；本地驱动与 S3 行为一致，存储地址不出平台。安全头：`Content-Disposition: attachment`（仅图片 `?inline=1` 可 inline）、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: sandbox; default-src 'none'`、`Cache-Control: private, no-store`。对象缺失 410（`ARTIFACT_GONE`），存储故障 503。
7. **终态后读到最新序号再关闭**：`failRun` 等在终态事件之后同事务还会写 `credit.updated`，SSE 收到终态事件后继续读到 Run 最新序号再关闭。
8. **“早于保留窗口”的判定**：逐条校验序号连续（不只首条；清理按 `run_id, seq` 顺序分批删除，不会留下中间空洞，但仍逐条兜底），或 Run 已终态、序号更大却读不到后续事件时，发送 `snapshot.required` 后关闭。未终态的 Run 不做此判定（序号可能刚在两次读取之间推进）。
9. **事件清理需要数据库放行**：13 的 `run_events_append_only` 触发器禁止删除。迁移 `20261223081000_run_events_retention` 改为：仍禁止修改；删除只在事务设置 `app.run_events_retention = 'on'` 时放行，且触发器复核 Run 终态超过 30 天。清理另外跳过“任务当前 Run 且任务未结束”的 Run（如待验收、争议中，PRD §10.2“未完成任务不得提前删除”），迁移 `20261223082000_artifact_lease` 把该条件也加入触发器，数据库层同样拒绝。`TRUNCATE` 不经过行级触发器（测试的 `resetDatabase` 依赖它），生产环境应以只授予 SELECT/INSERT/DELETE 的应用角色运行，由 19 部署交付负责。
10. **连接上限用 Redis 有序集合**：`sse:conn:<userId>` 按连接登记、心跳续期 60 秒；进程崩溃遗留的登记过期后自动不计数。心跳时用 MULTI 同时续写登记与键有效期（键被清除后会重建并带有效期）；本连接的登记已丢失时按新连接重新计数，超过上限则关闭该连接，登记丢失不会突破上限。Redis 不可用时拒绝建立连接（503，fail-closed），页面退回轮询快照。
11. **Markdown 渲染依赖**：采用 `react-markdown` + `remark-gfm`（设计待确认项 1）：不解析原始 HTML（`skipHtml`），链接只允许 http(s)/mailto 并加 `rel="noopener noreferrer nofollow"`，图片渲染为链接、不自动加载。代码块只做等宽展示，未做语法高亮（REQ-005.03 的“代码高亮”留作后续）。
12. **快照事件**：`GET /runs/:id` 在 REPEATABLE READ 事务内读取 Run、节点、最近 500 条事件与已入库产物，`lastSeq` 即 Run 序号（同一快照内一致）；节点上的 `artifacts` 只列已入库（CLEAN）产物的展示信息，不暴露服务方原始描述（来源地址等）。快照事件不含第 1 条时，页面从 `after=0` 订阅，由 SSE 补齐更早的历史并按 seq 去重；已终态的 Run 也会订阅一次补齐，服务端回放到终态事件后关闭。
13. **连接期间复核会话**：每次心跳按会话 ID 只读查询会话（不续期），会话失效（退出、过期、被撤销）后关闭事件流；客户端在握手阶段断开时（包括会话守卫查询期间已断开、`close` 事件已错过的情况：入口与每次 await 后按连接是否已销毁判断），不订阅、不登记、不启动定时器；写入遵守背压（`write` 返回 false 时等待 `drain`），连续 3 次读取失败关闭连接。
14. **取消前已入库的产物保留可见**：取消前已写 CLEAN 的产物仍可查看、下载；取消时未入库的产物作废，不再下载。

## 设计项

- [x] DES-001 artifact-ingest（关联 REQ-001）
  - 实现方案：
    - 新表 `artifacts`（迁移 `20261223080000_artifacts`）：owner、run、node、invocation、`ordinal`、来源版本、声明类型与 MIME、清洗后的文件名、来源地址（不对外）、`scan_status PENDING/CLEAN/REJECTED`、存储键、实际 MIME、大小、sha256、宽高、拒绝原因码与说明、网络尝试次数；唯一 `(invocation_id, ordinal)`；CHECK 保证 CLEAN 必有存储字段、REJECTED 必有原因码。
    - `finalize.completeSuccess`：有产物时节点保持处理中，写产物记录、`node.artifacts_processing`、Outbox；超过 10 个直接失败；已请求取消时不入库。
    - `apps/worker/src/execution/artifacts.ts` `ingestArtifacts`：下载校验 → 存储 → Run 行锁内条件更新 CLEAN + `artifact.created` → 全部 CLEAN 后节点 SUCCEEDED、`node.completed`、`succeedRun`（或取消收尾）；被拒 → `failRun(ARTIFACT_REJECTED)`。
    - `artifact-ingest` 消费者（并发 `ARTIFACT_INGEST_CONCURRENCY`，默认 2）；恢复器补投。
  - 涉及文件：`packages/database/prisma/schema.prisma` 与迁移、`packages/contracts/src/{delivery,jobs,errors}.ts`、`packages/agent-gateway/src/artifacts/download.ts`、`apps/worker/src/execution/{finalize,artifacts,recovery,deps,dispatch,status}.ts`、`apps/worker/src/queues/execution.ts`、`apps/worker/src/{main,config}.ts`。
  - 接口与数据变化：`artifacts` 表；事件 `node.artifacts_processing`、`artifact.created`，载荷增加 `artifactId`、`count`。
  - 验证方式：`apps/worker/test/artifact-ingest.int-spec.ts`、`packages/agent-gateway/test/artifact-download.spec.ts`（可重试分类）。
  - 完成证据：2026-12-21 本机：`artifact-ingest.int-spec.ts` 19/19、`artifact-download.spec.ts` 7/7 通过；Codex 三轮 CR + 定向复验通过（见 task.md CR 记录）。
- [x] DES-002 SSE 服务（关联 REQ-002）
  - 实现方案：`apps/api/src/delivery/`：`RunEventsHub`（进程内共用一条 Redis 订阅连接，按频道分发）；`RunStreamService`：owner 判定（否则 404）→ 连接登记（超限 429）→ 先订阅再按 seq 读历史与实时（串行补拉、合并通知）→ 心跳 15 秒、兜底补拉 5 秒 → 终态读到最新序号后关闭；`snapshot.required` 见差异 8。SSE `id` = seq、`event` = 类型、`data` = PRD §11.3 结构（`toRunStreamEvent`）。
  - 涉及文件：`apps/api/src/delivery/{run-events.hub,run-stream.service,delivery.controller,delivery.module}.ts`、`apps/api/src/app.module.ts`。
  - 接口与数据变化：`GET /api/v1/runs/:id/events`（`Last-Event-ID` 或 `after`）。
  - 验证方式：`apps/api/test/delivery.int-spec.ts`「REQ-002」（越权、断线补齐、终态关闭、P95 延迟、兜底补拉、心跳、连接上限、snapshot.required）。
  - 完成证据：2026-12-21 本机：`delivery.int-spec.ts` 13/13 通过（含 CR 回归 5 项）；Codex 复验通过。
- [x] DES-003 详情页面实时化（关联 REQ-003、REQ-004）
  - 实现方案：
    - 快照：`RunView.lastSeq`、`artifacts`、`NodeRunView.processingArtifacts`。
    - `useLiveRun`：先取快照，再以 `after=lastSeq` 订阅；按 seq 去重；每个事件合并刷新快照（页面状态以数据库快照为准，终态不回退）；断线显示“连接中断，正在重连”、退回 3 秒轮询，被服务端拒绝时退避手动重连；`snapshot.required` 重取快照后续订；终态关闭。
    - `LiveRunPanel`：进度“已完成节点 x / y”（产物处理中、等待服务方结果、等待重试），费用，节点与安全渲染的输出，产物，按节点筛选的日志（说明截断 200 字）。
    - `/runs/:id` 执行详情页；任务详情的执行历史可跳转。
  - 涉及文件：`apps/web/src/features/runs/*`、`apps/web/src/pages/jobs/JobDetail.tsx`、`apps/web/src/pages/runs/RunDetail.tsx`、`apps/web/src/{navigation,router}.tsx`、`apps/api/src/jobs/jobs-query.service.ts`。
  - 接口与数据变化：`RunView` 增加 `lastSeq`、`artifacts`；`NodeRunView` 增加 `processingArtifacts`。
  - 验证方式：`apps/web/e2e/run-realtime.spec.ts`、`apps/web/test/safe-markdown.spec.tsx`、`delivery.int-spec.ts`「REQ-003」。
  - 完成证据：2026-12-21 本机：`run-realtime.spec.ts` 3/3（E2E 全量 46 通过）、`safe-markdown.spec.tsx` 2/2、`delivery.int-spec.ts`「REQ-003」通过；代码高亮延期（差异 11）。
- [x] DES-004 产物交付（关联 REQ-005）
  - 实现方案：`ArtifactsService` 列表（只 CLEAN、owner）与读取；`ArtifactsController` 代理下载与安全头（差异 6）；`ArtifactList` 图片预览（经授权接口 inline）、Markdown/文本 ≤ 1 MB 弹窗预览（安全渲染）、下载。
  - 涉及文件：`apps/api/src/delivery/{artifacts.service,delivery.controller}.ts`、`apps/web/src/features/runs/ArtifactList.tsx`。
  - 接口与数据变化：`GET /api/v1/runs/:id/artifacts`、`GET /api/v1/artifacts/:id/download[?inline=1]`。
  - 验证方式：`delivery.int-spec.ts`「REQ-005」、`apps/web/e2e/artifacts.spec.ts`。
  - 完成证据：2026-12-21 本机：`delivery.int-spec.ts`「REQ-005」、`artifacts.spec.ts` 2/2 通过。
- [x] DES-005 事件保留清理（关联 REQ-006）
  - 实现方案：`apps/worker/src/queues/events-retention.ts`：每日调度，事务内设置放行标记后分批删除（每批 ≤ 5000，单次最多 200 批），条件见差异 9。
  - 涉及文件：`apps/worker/src/queues/events-retention.ts`、`apps/worker/src/main.ts`、`packages/contracts/src/queues.ts`、迁移 `20261223081000_run_events_retention`、`schema.prisma`（`runs.finished_at` 索引）。
  - 接口与数据变化：队列 `events-retention`。
  - 验证方式：`apps/worker/test/events-retention.int-spec.ts`。
  - 完成证据：2026-12-21 本机：`events-retention.int-spec.ts` 3/3 通过（含触发器拒删未结束任务当前 Run）。

## 待确认项

1. ~~`react-markdown` 为新增依赖~~：已采用（差异 11）。
2. 代码语法高亮未实现，是否需要引入高亮库待定。
3. 见 requirements.md 待确认项。

## 后续修复验收

- [x] **事件流心跳会话复核**。每 15 秒复核，连续 3 次查询失败或因上一轮未结束而错过复核时关闭并清理连接。复核成功清零，独立于事件补拉。确认会话无效时立即关闭。
- 2026-12-23 API 集成测试 `delivery.int-spec.ts`、`jobs-api.int-spec.ts` 和两组 acceptance 用例共 56 项通过。心跳测试注入两次失败、一次成功、三次失败，验证第六次复核后断开且 Redis 登记清零。
