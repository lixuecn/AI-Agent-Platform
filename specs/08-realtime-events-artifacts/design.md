# 08 实时执行事件、日志与产物交付 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 实时通信：SSE 为主，WebSocket 按需（来源：PRD §7.1）；NestJS 负责 API 与 SSE（来源：PRD §7.3）。
- 事件协议：eventId、sequence、type、runId、jobId、nodeId、timestamp、data；Last-Event-ID 或游标补齐；超出保留窗口先取快照（来源：PRD §9.2、FR-09）。
- 产物存对象存储，数据库记录类型、名称、大小、哈希与权限；Markdown 安全渲染；外部文件内容不可信（来源：PRD FR-09、§10）。
- 可复用模块：07 的 `run_events` 表、`appendRunEvent`、Redis 频道 `run:<id>:events`、`artifacts` 表、`RunsService`（[07 design](../07-job-execution/design.md)）；01 存储驱动；02 `SessionGuard`、`assertOwned`。
- 前端：React + Ant Design + TanStack Query（来源：PRD §7.1）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 SSE 端点（关联 REQ-001）
  - 实现方案：`RunEventsController` 使用原生响应流而非 `@Sse()`（需要读取 `Last-Event-ID` 并控制关闭时机）：设置 `Content-Type: text/event-stream`、`Cache-Control: no-cache, no-transform`、`X-Accel-Buffering: no`；`assertOwned(run)`；连接计数 Redis `INCR sse:user:<id>`（断开时 `DECR`，键 TTL 兜底）；流程：`cursor = parse(Last-Event-ID) ?? after ?? 0` → 若 `cursor > 0` 且 `cursor < minSeq(run) - 1` → 发送 `snapshot.required` 并结束 → 订阅 Redis `run:<id>:events`（每个 API 实例共享一个 subscriber 连接，内部按 runId 分发）→ 先补发 `seq > cursor` 的历史（分页 500）→ 收到通知时 `fetchAfter(cursor)` 推送并更新 cursor（单连接串行处理，避免乱序）→ 推送终态事件后 `res.end()`；`setInterval` 15 秒写 `: ping\n\n`；`req.on('close')` 清理。为避免订阅前后的竞态，先订阅再补发历史，并以 cursor 去重。
  - 涉及文件：`apps/api/src/run-events/{run-events.module.ts,run-events.controller.ts,run-events.service.ts,redis-fanout.ts,sse-writer.ts}`（新增）。
  - 接口与数据变化：`GET /api/v1/runs/:id/events`。
  - 验证方式：`sse.int-spec.ts`（越权 404、断线重连补齐无重复、终态关闭、连接上限、snapshot.required、延迟 P95）。测试客户端使用 `eventsource-parser` 解析原始流。
  - 完成证据：待开发
- [ ] DES-002 快照（关联 REQ-002）
  - 实现方案：`GET /runs/:id/snapshot`：一次事务读取 Run、NodeRun、`outputRef`（运行中则拼接已持久化的 delta 事件文本）、用量汇总、产物、`lastEventSeq`；读取使用 `REPEATABLE READ` 保证 lastSeq 与内容一致。
  - 涉及文件：`apps/api/src/runs/runs.controller.ts`、`runs.service.ts`（修改）、`packages/contracts/src/runs.ts`（新增 `runSnapshotSchema`）。
  - 接口与数据变化：`GET /api/v1/runs/:id/snapshot`。
  - 验证方式：`snapshot.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 前端事件订阅与执行详情（关联 REQ-003）
  - 实现方案：`useRunStream(runId)`：先 `GET snapshot` 初始化 Zustand store（runStatus、nodes、logs、outputText、usage、artifacts、lastSeq），再 `new EventSource(url?after=lastSeq, {withCredentials:true})`；`reducer(state, event)` 忽略 `seq <= lastSeq`；`onerror` 显示重连提示（浏览器自动重连并携带 Last-Event-ID）；收到 `snapshot.required` 时重新拉取快照并重建连接；终态后关闭。页面组件：`RunStatusHeader`（中文状态 Tag + 文字）、`NodeTimeline`（antd Timeline，显示“已完成 x / y”，未知时 Spin）、`RunLogs`（Table + 节点筛选 Select）、`OutputView`（`react-markdown` + `rehype-sanitize`，禁用原始 HTML）、`UsagePanel`。`/jobs/:id` 用 07 的详情接口取当前 runId 后挂载；`/runs/:id` 独立页面。
  - 涉及文件：`apps/web/src/features/runs/*`、`src/pages/RunDetail.tsx`（新增）、`src/pages/JobDetail.tsx`（修改，去掉轮询）。
  - 接口与数据变化：无。
  - 验证方式：`run-reducer.spec.ts`（去重、乱序）；Playwright `e2e/run-live.spec.ts`（`context.setOffline` 断网恢复、日志筛选、XSS 文本、关闭页面后重新进入）。
  - 完成证据：待开发
- [ ] DES-004 产物列表、下载与预览（关联 REQ-004）
  - 实现方案：`ArtifactsController`：`GET /runs/:id/artifacts`；`GET /artifacts/:id/download`（`assertOwned` → 存储 `get` 流式输出；对象不存在 410；`inline=1` 且类型为 png/jpeg/webp 时 inline；文件名用 RFC 5987 `filename*` 编码）。前端 `ArtifactList`：图片用 antd `Image`（src 为 inline 下载地址）；文本类先 `HEAD`/列表中的 size 判断 ≤ 1 MB 后 fetch 文本；Markdown 复用 `OutputView`；代码用 `prism-react-renderer` 高亮；模拟产物显示“模拟”Tag。
  - 涉及文件：`apps/api/src/artifacts/{artifacts.module.ts,artifacts.controller.ts,artifacts.service.ts}`、`apps/web/src/features/artifacts/*`（新增）。
  - 接口与数据变化：`GET /runs/:id/artifacts`、`GET /artifacts/:id/download`。
  - 验证方式：`artifacts.int-spec.ts`（越权 404、410、响应头、sha256 一致）；`e2e/artifacts.spec.ts`。
  - 完成证据：待开发
- [ ] DES-005 事件保留清理（关联 REQ-005）
  - 实现方案：Worker 维护任务（BullMQ repeatable job，每日 03:00）：循环 `DELETE FROM run_events WHERE ctid IN (SELECT e.ctid FROM run_events e JOIN runs r ON r.id=e.run_id WHERE r.finished_at < now() - interval '30 days' LIMIT 5000)` 直到影响行数为 0；保留天数 `RUN_EVENT_RETENTION_DAYS`。
  - 涉及文件：`apps/worker/src/maintenance/cleanup-run-events.ts`（新增）、`apps/worker/src/main.ts`（修改注册）。
  - 接口与数据变化：无。
  - 验证方式：`cleanup-run-events.int-spec.ts`。
  - 完成证据：待开发

## 待确认项

1. **PRD 之外的依赖**：react-markdown + rehype-sanitize（Markdown 安全渲染，PRD 要求）、prism-react-renderer（代码高亮）、eventsource-parser（测试中解析 SSE）。
2. 保留期与连接上限：同 requirements.md。
