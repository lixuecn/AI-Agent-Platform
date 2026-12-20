# 14 实时事件、日志与成果交付 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 事件先落库再通知；SSE + Redis 通知；客户端按 seq 去重（来源：PRD §7.1、FR-13）。
- 存储：01 存储驱动 `packages/agent-runtime/src/storage/*`（本地与 S3 兼容）；04 `packages/tools/src/artifact-store.ts`（key 规则、文件名清理）（来源：现有代码）。
- 下载与校验：09 `downloadArtifact`（受控出站、file-type、sharp 完整解码）（来源：09 设计）。
- NestJS SSE：`@Sse()` 或原生响应流；Nginx 关闭缓冲（19）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 artifact-ingest（关联 REQ-001）
  - 实现方案：`Artifact` 表增加 `nodeRunId?`、`invocationId?`、`ordinal`、`sourceAgentVersionId?`、`scanStatus PENDING/CLEAN/REJECTED`、`rejectReason?`，唯一 `(invocationId, ordinal)`；`apps/worker/src/queues/artifact-ingest.ts`：09 下载校验 → 存储 → 条件更新 CLEAN → 写 `artifact.created` 事件 → 若该 NodeRun 产物全部 CLEAN 则推进节点（调用 13/15 的完成函数）；拒绝时节点失败。
  - 涉及文件：`apps/worker/src/queues/artifact-ingest.ts`（新增）、schema 与迁移（修改）、`packages/contracts/src/queues.ts`（修改）。
  - 接口与数据变化：artifacts 增列。
  - 验证方式：`artifact-ingest.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 SSE 服务（关联 REQ-002）
  - 实现方案：`EventsController` `GET /runs/:id/events`：owner 判定 → 读取 Last-Event-ID → 历史分页推送 → 订阅 Redis `run:<id>` 频道，收到通知后从 `lastSentSeq` 读取新事件 → 心跳定时器（注意同步抛错保护）→ 终态后关闭；每用户连接计数用 Redis。
  - 涉及文件：`apps/api/src/events/*`（新增）。
  - 接口与数据变化：SSE 接口。
  - 验证方式：`sse.int-spec.ts`（断线补齐、终态关闭、连接上限、延迟 P95）。
  - 完成证据：待开发
- [ ] DES-003 详情页面实时化（关联 REQ-003、REQ-004）
  - 实现方案：`useRunEvents(runId)`（EventSource、seq 去重、断线状态、终态冻结）；时间线与日志组件；安全 Markdown 渲染（`react-markdown` + 禁用 HTML + 自定义 img 渲染为链接，需确认依赖）。
  - 涉及文件：`apps/web/src/features/runs/*`、`apps/web/src/pages/jobs/JobDetail.tsx`（修改）、`apps/web/src/pages/runs/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/run-realtime.spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 产物交付（关联 REQ-005）
  - 实现方案：`ArtifactsController`：列表、下载（S3 预签名 5 分钟或本地驱动代理流 + 安全头）；预览组件按类型。
  - 涉及文件：`apps/api/src/artifacts/*`、`apps/web/src/features/artifacts/*`（新增）。
  - 接口与数据变化：`GET /runs/:id/artifacts`、`GET /artifacts/:id/download`。
  - 验证方式：`artifacts.int-spec.ts`、`e2e/artifacts.spec.ts`。
  - 完成证据：待开发
- [ ] DES-005 事件保留清理（关联 REQ-006）
  - 实现方案：Worker 每日任务分批删除（每批 ≤ 5000）。
  - 涉及文件：`apps/worker/src/jobs/events-retention.ts`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`events-retention.int-spec.ts`。
  - 完成证据：待开发

## 待确认项

1. `react-markdown`（安全 Markdown 渲染）为新增依赖，需确认。
2. 见 requirements.md 待确认项。
