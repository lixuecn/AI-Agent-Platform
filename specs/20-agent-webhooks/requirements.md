# 20 Agent 签名回调与外部流事件（P1） — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) §3（P1 回调和外部流事件）、FR-05（P1 回调与 SSE 转换）、FR-13（模型流式片段 P1）、§8.1（cancel、/agent/info、签名回调路由）、§8.6（Webhook 签名、时间窗、inbox、去重、乱序）、§10（webhook_events）、§11.1（POST /webhooks/agent/:agentId）、§11.3（message.delta）、§12.1（Webhook 伪造/重放）、AT-32。

## 目标

允许异步 Agent 通过签名 Webhook 主动推送状态与结果，减少轮询；接收端防伪造、防重放、去重并按状态机处理乱序；可选地把服务方授权的流式片段转为 SSE 事件；补充取消接口调用。

## 用户

外部 Agent（发送回调）、平台（接收与处理）、任务发布者（看到更及时的状态）。

## 范围

- 每个 Agent 独立的回调签名密钥（与访问 Token、模型 Key 区分）：生成、掩码、轮换。
- `POST /api/v1/webhooks/agent/:agentId`：原始字节签名验证、时间窗、事件 ID 去重、归属与 Invocation 对应关系、序号、inbox 持久化后 2xx。
- Inbox 处理：按状态机推进 Invocation，终态不回退，冲突触发核对。
- 流式片段 `message.delta`（服务方授权且符合数据政策）：批量合并后写事件。
- 取消接口：Agent 声明支持时，用户取消触发 `cancelUrlTemplate` 调用。

## 非目标

- 平台主动向外部推送 Webhook；A2A（P2）。

## 需求

### REQ-001 回调密钥

- 业务规则：开发者在服务配置中生成回调密钥（显示一次明文，之后仅掩码），加密存储（08 信封加密）；支持轮换（新旧密钥在 24 小时宽限期内同时有效）。
- 验收条件：密钥明文只在生成响应中出现一次；轮换宽限期内两把密钥均可验签，过期后旧密钥失败。

### REQ-002 接收与验证

- 业务规则：头 `X-Event-Id`、`X-Timestamp`（UTC 秒）、`X-Signature: v1=<hex>`；签名原文 `timestamp + "." + eventId + "." + 原始请求字节`，HMAC-SHA256，固定时间比较；时间窗 ±5 分钟；校验 agentId 归属、invocationId 属于该 Agent、externalTaskId 一致、sequence；验证通过先写 `webhook_events`（agent_id, event_id 唯一）再返回 2xx；重复事件返回 2xx 不重复处理；验证失败 401/400 且不泄露原因细节。
- 验收条件：伪造签名、超窗、他人 Agent 的 Invocation 均被拒绝；同一事件投递 3 次只处理一次（AT-32）。

### REQ-003 Inbox 处理

- 业务规则：异步 Worker 按 (invocationId, sequence) 处理：只允许状态机前进；终态后的事件仅记录观测字段；与轮询结果冲突时转人工核对，不依据未经验证的自报状态直接扣费；回调到达后取消对应的待执行轮询（轮询仍作为兜底与对账）。
- 验收条件：乱序（先 SUCCEEDED 后 RUNNING）不回退；重复成功回调不重复计费。

### REQ-004 流式片段

- 业务规则：Agent 版本声明 `streamingAllowed` 且 dataPolicy 允许时，`invocation.delta` 回调内容合并（≥ 500 ms 或 ≥ 2 KB）后写 `message.delta` 事件，单 Run delta 总量上限 256 KB；前端合并展示。
- 验收条件：高频片段被合并，事件数显著少于片段数；超过上限后不再写入并提示。

### REQ-005 取消接口

- 业务规则：Agent 声明 cancelUrlTemplate 时，13 的取消在 CANCEL_REQUESTED 阶段调用取消接口（受控出站、同凭据），取消只是请求，需外部确认终态。
- 验收条件：桩服务收到取消请求并返回 CANCELLED 后 Run CANCELLED。

## 待确认项

1. 宽限期 24 小时、delta 合并阈值与上限为假设值。
