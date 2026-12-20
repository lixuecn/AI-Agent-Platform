# 09 Agent Gateway 与受控出站 — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) FR-04（接口测试）、FR-05（唯一出站、adapter、200/202 标准化、错误分类、产物 URL 不可信）、§7.3（调用前持久化 Invocation 与幂等键）、§8（协议 8.1–8.5、8.7、8.8）、§11.1（/developer/agents/:id/test）、§12.1（SSRF、DNS rebinding、恶意响应/产物 URL）、AT-07、AT-08、AT-13、AT-28。

## 目标

提供平台调用外部 Agent 的唯一出口：按 Agent 版本选择协议适配器，加载凭据，经受控出站（防 SSRF 与 DNS rebinding）发起请求，把同步/异步/错误响应标准化为统一结果；提供开发者接口测试与产物 URL 的隔离下载。

## 用户

调度 Worker（13/15）、开发者（接口测试）、08（挑战文件获取）、14（产物下载入库）。

## 范围

- 受控出站客户端 `SafeHttpClient`：协议/端口白名单、DNS 全量解析校验、连接绑定已校验 IP、禁止重定向、私网/保留/metadata 地址阻断、超时与响应大小限制、TLS 主机校验保留。
- 适配器：`marketplace-http-v1`（执行、状态查询）、`legacy-messages`（执行）。
- 统一调用结果与错误分类（可重试 / 不可重试 / 结果不明）。
- 网关入口：输入 Schema 校验、外发授权检查、凭据加载、请求头构造、输出 Schema 校验。
- 开发者接口测试：健康、鉴权、Schema、超时、错误格式、幂等、异步状态；测试 Run 记录与脱敏结果。
- 产物 URL 隔离下载器（被 14 的 artifact-ingest 使用）。

## 非目标

- Invocation 持久化、重试编排、轮询调度、并发租约（见 [13](../13-job-dispatch/requirements.md)、[10](../10-service-governance/requirements.md)）。
- Webhook、流式（P1，[20](../20-agent-webhooks/requirements.md)）；A2A 适配（P2，[30](../30-a2a-sdk/requirements.md)）。
- 取消接口调用（P1，随 20/21 补充；P0 采用协作式取消，见 13）。

## 需求

### REQ-001 受控出站

- 业务规则：
  - 生产模式只允许 https 与审核端口；URL 不得含用户信息；
  - 解析所有 A/AAAA 记录，任一为私网（10/8、172.16/12、192.168/16）、回环、链路本地（169.254/16、fe80::/10）、唯一本地（fc00::/7）、CGNAT（100.64/10）、组播、保留、未指定地址、IPv4 映射的 IPv6 私网、云 metadata（169.254.169.254、fd00:ec2::254）即拒绝；
  - 建立连接时绑定已校验的 IP（自定义 lookup），防 DNS rebinding，同时保留 SNI 与证书主机名校验；
  - 默认不跟随重定向（3xx 视为协议错误）；
  - 连接、首字节、总时长超时；响应体按调用类型限制大小（执行/状态 ≤ 1 MB，产物 ≤ 20 MB）并流式截断；
  - 测试、健康、轮询、下载共用同一客户端（PRD §12.1）。
  - 本地开发模式（07 待确认项 3 的开关）可放行指定网段，生产不可用。
- 验收条件：安全测试覆盖 localhost、127.0.0.1、0.0.0.0、[::1]、十进制/八进制/十六进制 IP 写法、IPv6 私网、IPv4 映射 IPv6、metadata 地址、DNS 首次公网二次私网（rebinding 桩）、302 到私网、`file:`/`gopher:` 协议、超大响应，全部被拒绝（AT-28）。

### REQ-002 统一调用与适配器

- REQ-002.01 网关入口：`invoke({agentVersion, invocationId, idempotencyKey, requestId, input, attachments, jobId, runId, nodeId, signal})`：校验 input 符合版本 inputSchema；检查调用方已提供“外发授权已确认”标记（13 负责记录用户确认）；加载凭据（08）；按 protocolVersion 选择适配器；返回统一结果。
- REQ-002.02 `marketplace-http-v1`：POST executeUrl，头 `Authorization: Bearer`、`Idempotency-Key`、`X-Request-Id`、`Content-Type`；请求体按 05 契约，只含任务所需数据，不含用户 Token；200 → 校验 syncResult（invocationId 必须一致、status=SUCCEEDED、output 符合 outputSchema）→ `{kind:"succeeded", output, artifacts, usage}`；202 → 校验 asyncAccepted → `{kind:"accepted", externalTaskId, pollAfterMs}`（pollAfterMs 夹在平台上下限内）；状态查询只用注册的 statusUrlTemplate 填入编码后的 externalTaskId，忽略响应中的任何 URL。
- REQ-002.03 `legacy-messages`：把 input 转为 `{messages:[{role:"user", content}]}`（input 需含 prompt 或 text），响应 `{text}` 转为 `output.text`；不提供幂等、异步与取消保证，失败或不明结果默认不自动重试（PRD §8.8）。
- 验收条件：同一 `invoke` 能调用 05 示例服务的同步、异步与 legacy 接口；不兼容响应进入明确失败（AT-07、AT-08）；请求快照不含用户会话与模型 Key。

### REQ-003 错误分类

- 业务规则（PRD §8.7）：
  - 400/422 或输入不兼容 → `FAILED_PERMANENT`（`AGENT_INPUT_REJECTED`）；
  - 401/403 → `FAILED_PERMANENT`（`AGENT_AUTH_FAILED`），触发凭据告警标记；
  - 404/410 → `FAILED_PERMANENT`（`AGENT_ENDPOINT_GONE`）；
  - 409 → `CONFLICT`（`IDEMPOTENCY_CONFLICT`），不自动换键；
  - 429/503 → `RETRYABLE`，携带 Retry-After；若无法证明未受理则同时标记 `mayHaveExecuted`；
  - 其他 5xx、连接重置、超时、响应读取中断 → `UNKNOWN`（可能已执行）；
  - 2xx 但 JSON 或 Schema 无效 → `PROTOCOL_ERROR`（可能已执行）；
  - 服务方返回的 `error{code, message, retryable}` 只作为参考，消息经截断与脱敏后才可展示。
- 验收条件：单元测试为每类状态码与网络异常断言分类；外部错误消息中的疑似密钥被脱敏。

### REQ-004 接口测试

- 业务规则：`POST /api/v1/developer/agents/:id/test {mode:"contract"|"sample", input?}`（owner）：contract 模式按 05 契约测试工具逐项检查（health、错误 Token 鉴权失败、正确 Token、输入/输出 Schema、超时、错误结构、幂等重放、异步轮询至终态）；sample 模式用开发者提供的非敏感输入执行一次真实调用；结果记录为测试记录（时间、逐项结果、脱敏的请求/响应摘要），供 07 的发布前置条件使用；测试明确区分 mock/live，并受测试频率限制（每 Agent 每分钟 ≤ 5 次）与并发 1。
- 页面：`/developer/agents/:id/test` 显示逐项结果与摘要。
- 验收条件：对 05 示例服务 contract 测试全部通过；错误 Token 时鉴权项失败且 Agent 不能提交审核（AT-06）；测试记录中无凭据明文。

### REQ-005 产物 URL 隔离下载

- 业务规则：`downloadArtifact(url, {allowedTypes, maxBytes})`：只接受 https（开发开关除外），经 `SafeHttpClient`；按魔数检测实际类型并与 allowedArtifactTypes、声明 mimeType 比对；图片复用 04 的 `validateImage`（sharp 完整解码）；超限、类型不符、无法解码均拒绝；返回字节流与元数据，由 14 存储。浏览器不得直接加载外部产物 URL。
- 验收条件：指向私网的产物 URL 被拒绝；声明 image/png 实为 HTML 的内容被拒绝；合法图片通过。

## 待确认项

1. 出站代理形态：PRD 建议受控出站代理；假设 P0 在进程内实现 `SafeHttpClient`（自定义 lookup + IP 校验），生产部署再叠加网络层出口策略（19）。
2. 平台对 pollAfterMs 的上下限（1 s – 60 s）、响应大小上限为假设值。
3. legacy-messages 的输入映射：假设取 input.prompt，缺失时取 input.text。
