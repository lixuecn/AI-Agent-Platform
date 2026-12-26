# 20 Agent 签名回调与外部流事件（P1） — 设计

## 技术背景

> 技术背景来自 `AGENTS.md`、PRD 与现有代码（2026-12-26 开发前核对）。

- 凭据加密：08 `CredentialsCrypto`（来源：08 设计）。
- 原始请求体：NestJS 需开启 `rawBody`（`NestFactory.create(..., { rawBody: true })`）以验签（来源：NestJS 文档，实施时验证 Nest 12 行为）。
- 状态机与事件：13 Invocation 状态机、`appendRunEvent`；09 适配器（取消调用）（来源：13/09 设计）。
- 测试命令：`pnpm test`（来源：根 `package.json`）。

## 设计项

- [x] DES-001 回调密钥（关联 REQ-001）
  - 实现方案：`AgentWebhookSecret(agentId, version, ciphertext..., validUntil?)`；生成与轮换接口；验签时取有效版本集合。
  - 涉及文件：`apps/api/src/webhooks/secrets.*`（新增）、schema。
  - 接口与数据变化：`POST /developer/agents/:id/webhook-secret`。
  - 验证方式：`webhook-secrets.int-spec.ts`。
  - 完成证据：待开发
- [x] DES-002 接收端点与 Inbox（关联 REQ-002、REQ-003）
  - 实现方案：`WebhooksController`（`@Public`，rawBody，限流）；`WebhookEvent(agentId, eventId, invocationId, seq, payloadDigest, payload, status RECEIVED/PROCESSED/CONFLICT, receivedAt)`；Outbox → `agent-webhook` 处理 Worker → 13 终态处理函数（与轮询共用）。
  - 涉及文件：`apps/api/src/webhooks/*`、`apps/worker/src/queues/agent-webhook.ts`（新增）。
  - 接口与数据变化：`POST /webhooks/agent/:agentId`；`webhook_events` 表。
  - 验证方式：`webhooks.int-spec.ts`（伪造、超窗、重复、乱序、冲突）。
  - 完成证据：待开发
- [x] DES-003 流式片段与取消（关联 REQ-004、REQ-005）
  - 实现方案：delta 合并缓冲（Redis 按 Invocation 累积，定时刷写事件）；09 适配器新增 `cancel`；13 取消流程调用。
  - 涉及文件：`apps/worker/src/execution/delta-buffer.ts`、`packages/agent-gateway/src/adapters/marketplace-http-v1.ts`（修改）。
  - 接口与数据变化：新增事件类型 `message.delta`。
  - 验证方式：`delta-buffer.spec.ts`、`cancel-remote.int-spec.ts`。
  - 完成证据：待开发

## 开发前核对与决定（2026-12-26）

用户决定：
- **D-01 回调终态以查询确认**：签名回调只作为“立即查询”的触发信号。收到终态回调后，平台马上按注册的状态地址查询一次，由查询结果收尾和结算；回调携带的 output 不作为结算依据。查询仍在执行时，按原退避继续轮询；查询得到的终态与回调声明的终态不一致时（例如回调成功、查询失败），转为结果不明（UNKNOWN_OUTCOME），交给 18 人工核对。这样即使回调密钥泄露，也伪造不出成功结果。
- **D-02 示例服务同步支持**：`agent-provider-service` 增加取消接口和可选的签名回调发送（配置回调地址与密钥后开启，不配置时行为不变），用于本地真实联调。

核对现有代码后的实现口径：
- **D-03 回调地址不放进请求体**：协议请求的 `callback` 保持 `null`。现有服务方（含示例服务）会校验 `callback === null`，改动会破坏兼容。回调地址固定为 `{PUBLIC_API_BASE_URL}/api/v1/webhooks/agent/:agentId`，在开发者中心展示，由服务方自行配置。
- **D-04 只接受异步调用的回调**：回调必须对应该 Agent 的、已受理（ACCEPTED，有 externalTaskId）的调用。调用仍是 SENT、尚未写入 externalTaskId 时（受理响应与回调竞争），返回 409，服务方按退避重投。
- **D-05 原始字节验签**：API 关闭 Nest 默认 body parser，为 `/api/v1/webhooks` 单独挂载 raw parser（上限 1 MiB，与调用响应上限一致），其余路由照旧使用 json/urlencoded parser。
- **D-06 取消待执行轮询的方式**：回调处理直接以“下一序号”执行一次状态查询（复用 `pollInvocation` 的序号认领）。已排好的延迟查询任务因认领不到序号而跳过，无需从队列中删除。
- **D-07 流式片段的开关**：草稿新增 `streamingAllowed`（默认 false），随版本快照冻结并经审核。dataPolicy 描述的是服务方对数据的保留方式，不影响把输出预览推给任务所有者，因此 REQ-004 中“dataPolicy 允许”按“版本声明 streamingAllowed”实现。片段合并不使用 Redis 缓冲：片段先写入 inbox，由延迟 500 ms 的刷写任务合并（未刷写的片段累计达到 2 KB 时立即刷写），每个事件的文本不超过 4 KB，单个 Run 累计不超过 256 KB。
- **D-08 远程取消**：Run 进入 CANCEL_REQUESTED 时（用户或管理员取消），以及取消期间刚刚受理的调用，如果版本注册了 `cancelUrlTemplate`，就经 Outbox 调用取消接口（受控出站，使用同一凭据），调用后立即查询一次确认；暂时失败最多重试 3 次。取消只是请求，Run 只在外部确认终态后才转为 CANCELLED。

## Codex CR 第 1 轮修复（2026-12-26）

- **S-01 终态声明持久化**：回调声明写入调用的 `claimed_outcome` / `claim_event_id`（迁移 `20261229110000_webhook_claims`）。所有状态查询（回调触发、取消确认、普通退避、恢复补投）都在 Run 锁内重读声明并比较，声明不随任务载荷传递。冲突时 `markUncertain` 未生效（已被更新的查询取代或已收口）返回 `late`，Inbox 不记“已转人工核对”。
- **S-02 三种终态严格比较**：查询结果映射为 `SUCCEEDED | FAILED | CANCELLED | null`，与声明逐一比较，FAILED 与 CANCELLED 不互相替代；只有查询仍在执行或暂时失败（null）时继续退避，后续查询仍按声明比较。
- **M-01 截断状态持久化**：Run 增加 `delta_truncated`，首次超出 256 KB（含剩余预算为 0 或装不下一个字符）时写一次 `message.delta_truncated`，之后的片段全部丢弃；`delta_bytes` 为实际写入字节，CHECK 上限 262144。
- **M-02 锁顺序统一**：轮询“仍在执行”的写回事务先 `lockRun` 再条件更新调用，与收口、取消、流式刷写一致（先 Run 后调用）。
- **M-03 Inbox 原子认领与终态事件规则**：终态事件在 Run 锁内以 `RECEIVED → PROCESSED` 条件更新认领，重复投递与恢复补投认领不到。同一调用以首个终态声明为准：相同声明重复到达只记观测；与首个声明不同视为服务方自相矛盾，转人工核对。终态事件不按 seq 判先后；执行中事件只记录。立即查询认领不到序号时不再重试队列任务：声明已持久化，正在进行的查询同样会比较。
- **M-04 远程取消恢复**：恢复器扫描 Run 仍为 CANCEL_REQUESTED、调用仍 ACCEPTED、注册了取消地址、该节点还没有 `invocation.cancel_sent`、且最近一条取消 Outbox 已不在待投递状态并超过 2 分钟的调用，按该条的尝试序号补投（不从第 1 次重新计数，不突破 3 次上限）。
- **A-01 约束**：未销毁密钥的密文四项必须齐全；`claimed_outcome` 取值与 `claim_event_id` 成对；Inbox 以 `(invocation_id, agent_id)` 复合外键引用 `agent_invocations(id, agent_id)`，保证调用存在且归属一致。
- **A-02 UUID 规范化**：密钥生成与查看用数据库返回的 `agent.id`，接收端把路径中的 Agent ID 规范为小写后再取密钥、比较归属、计算限流键。

## Codex CR 第 2 轮修复（2026-12-26）

- **M-04 回归：补投可能重复发送**：调用增加 `cancel_attempt` / `cancel_attempted_at`（迁移 `20261229120000_remote_cancel_attempts`，CHECK 0–3 且两列成对）。每次发送前以 `cancel_attempt = N-1 → N` 条件更新认领本次尝试，同序号的原任务与补投任务（串行或并发）只发送一次；耗尽或已发送成功后迟到的任务跳过；总发送次数不超过 3 次。
- 恢复补投的序号由认领状态决定：最近一条取消任务的序号尚未认领 → 沿用该序号；已认领但超过 2 分钟没有结果（发送中断）→ 下一序号；最近一次认领未满 2 分钟（可能仍在发送）不补投；3 次都已认领不再补投。
- 后续事项 1（已顺带处理）：查询为成功而调用上已有非成功声明时直接走冲突，不先调用 `prepareOutput` 写对象存储。
- 后续事项 2（未处理，记入 task.md）：首次轮询与流式刷写并发的 PostgreSQL 锁顺序回归测试；锁顺序已统一为先 Run 后调用。

## 验收结论（2026-12-26）

Codex 第 1 轮 8 项 → 第 2 轮关闭 7 项 → 针对性复验关闭 M-04，通过。后续事项 F-01、F-02 与并发锁顺序补测记入 task.md。证据见 task.md“验证记录”。

## 待确认项

1. 见 requirements.md 待确认项。
