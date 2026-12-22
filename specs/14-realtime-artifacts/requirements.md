# 14 实时事件、日志与成果交付 — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) FR-05（产物 URL 不可信、隔离下载与扫描）、FR-09（artifact-ingest 队列）、FR-13（SSE、序号与补齐、成果存储与元数据、安全预览）、§6（/jobs/:id、/runs/:id）、§10（run_events、artifacts）、§10.2（数据保留建议）、§11.1（/runs/:id/events、/runs/:id/artifacts、/artifacts/:id/download）、§11.3（SSE 事件契约）、§12.1（恶意响应/产物 URL、XSS）、AT-12、AT-22、AT-23。

## 目标

外部 Agent 返回的产物经隔离下载、校验、扫描后存入对象存储，只以授权方式交付；已持久化的 Run 事件通过 SSE 实时推送给有权限的用户，断线可补齐且不回退终态。

## 用户

任务发布者；13/15（投递产物入库、写事件）。

## 范围

- artifact-ingest 队列：产物 URL 隔离下载（09）、类型/大小/归属校验、图片完整解码、扫描状态、入库、`artifact.created` 事件、节点完成推进。
- SSE：鉴权、历史补齐、实时接续、心跳、去重、快照回退。
- Run 快照接口。
- 任务/运行详情的实时状态、分配与调用摘要、节点时间线、日志筛选、费用变化。
- 产物列表、安全预览、限时授权下载。
- 事件保留清理（30 天）。

## 非目标

- 事件写入与序号分配（见 [13 REQ-011](../13-job-dispatch/requirements.md)）。
- 工作流运行图（见 [15](../15-workflow-orchestration/requirements.md)）。
- 外部流式片段 `message.delta`（P1）。
- 恶意软件引擎扫描（见待确认项 1）。

## 需求

### REQ-001 产物入库

- REQ-001.01 投递：13/15 收到含 artifacts 的成功结果后，为每个产物描述写入 `artifacts`（scan_status=PENDING，不可见）并投递 `artifact-ingest`；NodeRun 保持 RUNNING（子状态“产物处理中”），全部产物入库成功后 NodeRun SUCCEEDED。
- REQ-001.02 校验：调用 09 `downloadArtifact`：https、受控出站、大小 ≤ 20 MB、实际类型属于版本 allowedArtifactTypes 且与声明 mimeType 一致、图片完整解码；文本类做 UTF-8 校验；超过数量上限（每次调用 ≤ 10 个）拒绝。通过 → 存对象存储（key `artifacts/<yyyy>/<mm>/<uuid>`），记录 owner（Job owner）、runId、nodeRunId、invocationId、mime、size、sha256、来源 Agent 版本、scan_status=CLEAN；失败 → scan_status=REJECTED、原因码，NodeRun FAILED（`ARTIFACT_REJECTED`，不计费）。
- REQ-001.03 重试：下载的网络错误按退避重试最多 3 次；URL 过期等不可恢复错误直接 REJECTED。
- 验收条件：集成测试：合法 PNG 入库且 sha256 一致；指向私网的 URL、声明 PNG 实为 HTML、超大文件均被拒绝且节点失败、不对用户可见（AT-23）；重复投递不重复入库（invocationId + 序号唯一）。

### REQ-002 SSE 事件流

- REQ-002.01 鉴权：`GET /api/v1/runs/:id/events` 需会话（未登录 401）且为 Job owner（非 owner 或不存在一律 404，不泄露存在性）。
- REQ-002.02 补齐与接续：读取 `Last-Event-ID`（seq）或 `after`，先按序推送历史事件再推实时事件；SSE `id` 为 seq、`event` 为类型、`data` 为 PRD §11.3 结构；收到通知后按序从数据库读取，保证不跳号不重复；请求序号早于保留窗口时发送 `snapshot.required` 后关闭。
- REQ-002.03 心跳与结束：每 15 秒心跳；Run 终态推送后关闭；每用户 SSE 连接 ≤ 10。
- REQ-002.04 实时性：事件持久化到在线浏览器 P95 ≤ 2 s（PRD §12.3）。
- 验收条件：读取 5 个事件后断开，带 Last-Event-ID 重连无重复且补齐；终态后流关闭；越权 404（AT-22）。

### REQ-003 Run 快照

- 业务规则：`GET /api/v1/runs/:id`（13 已有）补充 `lastSeq`、节点与 Invocation 状态（含 WAITING_EXTERNAL、UNKNOWN）、费用（冻结/已结算）、已入库产物；客户端用 `after=lastSeq` 继续订阅。
- 验收条件：快照与数据库一致；按 lastSeq 订阅不重复。

### REQ-004 详情页面

- REQ-004.01 实时状态：`/jobs/:id`、`/runs/:id` 订阅事件，按 seq 去重；断线显示“连接中断，正在重连”，恢复后补齐；终态不因迟到事件回退。
- REQ-004.02 进度：不显示伪造百分比，显示“已完成节点 x / y”或不确定进度；异步等待显示“等待服务方结果”。
- REQ-004.03 日志：分配、调用受理、重试、状态不明、错误摘要（截断与脱敏）、产物入库；按节点筛选；不展示外部原始响应。
- REQ-004.04 外部文本输出：Markdown 安全渲染（不执行 HTML/脚本，链接加 `rel="noopener noreferrer"` 且外部图片不自动加载）。
- 验收条件：E2E 断网恢复后最终状态与数据库一致；输出含 `<script>` 时不执行；外部图片链接不被自动请求。

### REQ-005 产物交付

- REQ-005.01 列表：`GET /api/v1/runs/:id/artifacts` 只返回 CLEAN 产物（owner）。
- REQ-005.02 下载：`GET /api/v1/artifacts/:id/download` 校验 owner，返回限时签名链接或代理下载；响应头 `Content-Disposition: attachment`（图片 `?inline=1` 可 inline）、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: sandbox`；非 owner 404；对象缺失 410。
- REQ-005.03 预览：图片预览；文本/Markdown/JSON/CSV/代码 ≤ 1 MB 页面预览（安全渲染、代码高亮，不执行）；其他仅下载。
- 验收条件：越权下载 404；下载内容 sha256 一致；E2E 预览图片与 Markdown 并下载（AT-23）。

### REQ-006 事件保留

- 业务规则：每日分批清理终态超过 30 天的 Run 的 `run_events`；Run、节点、Invocation、费用与产物元数据保留；产物对象 90 天清理策略见待确认项 2。
- 验收条件：31 天前终态的 Run 事件清理后快照仍可获取；30 天内不受影响。

## 待确认项

1. 扫描：PRD 要求“扫描后保存”；假设 P0 扫描 = 类型/结构/解码校验，接入 ClamAV 等恶意软件引擎作为 19 的部署可选项。
2. 产物 90 天保留、用户删除与审计保留按 PRD §10.2 待评审，本目录不实现产物自动清理。
3. 每次调用产物数量上限（10，与 REQ-001.02 一致）与单文件 20 MB 为假设值。
