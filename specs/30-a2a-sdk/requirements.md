# 30 A2A 协议适配与开发者 SDK（P2） — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) §3（P2 A2A 兼容、开发者 SDK）、§8.1（marketplace-http-v1 为 P0 协议，A2A 为后续适配）、§15（P2 路线）。外部 Agent 的 P0 接入见 [05](../05-agent-provider-service/requirements.md)–[11](../11-pricing-rewards/requirements.md)。

## 目标

在 marketplace-http-v1 之外，增加 A2A（Agent2Agent）协议适配器，使声明 A2A 的外部 Agent 可以注册、校验并被调度；同时提供开发者 SDK（TypeScript 首发），降低实现协议、验签与幂等的成本。

## 用户

外部 Agent 开发者；平台网关。

## 范围

- 09 网关新增 `a2a` 协议适配器（Agent Card 发现、任务提交、状态查询与结果映射到 Invocation）。
- 07 注册允许 `protocol=a2a`，接口测试与 08 的验证流程沿用。
- `@agent-studio/provider-sdk`（独立发布包）：请求验签、幂等存储接口、同步/异步响应辅助、Webhook 签名（20）、本地契约测试命令。

## 非目标

- 平台向外暴露 A2A 服务端；多语言 SDK（Python 等后续评估）。

## 需求

### REQ-001 A2A 适配

- 业务规则：按 A2A 规范版本（实施时确认）读取 Agent Card，映射能力到能力字典（未映射的能力拒绝注册）；任务提交与查询经 09 SafeHttpClient；A2A 状态映射到 Invocation 状态，未知状态归为 UNKNOWN_OUTCOME；凭据沿用 08。
- 验收条件：A2A 桩服务注册、接口测试通过并完成一次调用；未知状态进入人工核对。

### REQ-002 开发者 SDK

- 业务规则：SDK 提供 Express/Fastify 中间件与无框架处理函数；默认内存幂等存储，可替换；附 `provider-sdk contract` 命令复用 05 的契约测试。
- 验收条件：用 SDK 写的示例服务通过 `pnpm provider:contract`。

## 待确认项

1. A2A 规范版本与是否需要流式（SSE）支持。
2. SDK 是否发布到公共 npm 及其许可证。
