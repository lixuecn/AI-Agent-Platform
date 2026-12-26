# Agent 示例服务（Marketplace HTTP v1）

一个可独立部署的外部 Agent 服务示例。同一进程提供三种能力：

| 能力     | 接口                                              | 模式                                                              |
| -------- | ------------------------------------------------- | ----------------------------------------------------------------- |
| 文案生成 | `POST /agents/copywriter/tasks`                   | 同步，返回 200                                                    |
| 图片生成 | `POST /agents/image/tasks`                        | 异步，返回 202；用 `GET /agents/image/tasks/:externalTaskId` 查询 |
| 取消图片 | `POST /agents/image/tasks/:externalTaskId/cancel` | 取消执行中的图片任务（平台远程取消）                              |
| 代码生成 | `POST /agents/code/tasks`                         | 同步，返回 200（只生成代码，服务不执行）                          |
| 兼容演示 | `POST /api/copywriter`                            | `legacy-messages` 格式：`{messages}` → `{text}`                   |
| 健康检查 | `GET /health`                                     | 无需认证                                                          |

协议说明见平台 PRD §8。机器可读的 JSON Schema 在平台仓库 `packages/contracts/schemas/agent-protocol/`。

本目录不依赖平台代码，可以直接拷出作为独立仓库。运行时没有第三方依赖：只用 Node.js 22 的 `http` 和 `node:sqlite`。

## 本地运行

需要 Node.js 22.13 或更高版本。

```bash
cp .env.example .env              # 修改 AGENT_SERVICE_TOKEN
set -a && . ./.env && set +a
npm start                         # 监听 0.0.0.0:3005
curl http://localhost:3005/health
```

调用示例：

```bash
curl -X POST http://localhost:3005/agents/copywriter/tasks \
  -H "Authorization: Bearer $AGENT_SERVICE_TOKEN" \
  -H "Idempotency-Key: inv_001" -H "X-Request-Id: req_001" \
  -H "Content-Type: application/json" \
  -d '{"protocolVersion":"marketplace-http-v1","jobId":"job_001","runId":"run_001","nodeId":"copy",
       "invocationId":"inv_001","agentVersion":1,"input":{"prompt":"为小猫咖啡店写一句标语","tone":"活泼"},
       "attachments":[],"limits":{"timeoutSeconds":60},"callback":null}'
```

运行测试：`npm test`。

## Docker 运行

```bash
docker build -t agent-provider:1.0 .
docker run -d --name agent-provider --restart unless-stopped \
  --env-file .env -v agent-provider-data:/app/data \
  -p 127.0.0.1:3005:3005 agent-provider:1.0
docker inspect --format '{{.State.Health.Status}}' agent-provider   # healthy
```

- 镜像以非 root 用户（`node`）运行，只包含生产依赖。
- 幂等记录和图片产物保存在 `/app/data`，必须挂载持久卷。容器本地文件不能作为唯一存储。
- 平台开发编排中可以执行 `docker compose -f infra/docker-compose.yml --profile provider up -d`，以 `provider:3005` 启动本服务。启动前需要设置 `PROVIDER_AGENT_SERVICE_TOKEN`。

生产部署时，请在服务前放置 HTTPS 反向代理（有效证书、限流、访问日志脱敏），并把 `PUBLIC_BASE_URL` 设为你的 https 域名，这样产物下载地址才是 https。

## mock 与 live 模式

|      | mock（默认）                                           | live                                                                                    |
| ---- | ------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| 结果 | 确定性的模拟文案、代码与图片，`output.simulated: true` | 调用真实模型                                                                            |
| 费用 | 无                                                     | **由服务方承担**：每次文案、代码调用消耗文本模型额度；每张图片消耗图片模型额度          |
| 配置 | 无需模型 Key                                           | `MODEL_MODE=live`、`MODEL_API_KEY`、`MODEL_ID`、`IMAGE_MODEL_ID`，可选 `MODEL_BASE_URL` |

live 模式使用 OpenAI 兼容接口：文本走 `/chat/completions`，图片走 `/images/generations`。任何兼容这两个接口的供应商或本地模型服务都可以使用。模型 Key 只放在服务端环境变量里，不会出现在日志、响应或 URL 中。

图片模型返回 URL 而不是 base64 时，需要配置 `IMAGE_DOWNLOAD_HOSTS`（模型供应商的图片 CDN 主机）。下载只走 https，只连接公网地址，并且不跟随重定向；未配置时，这类结果会被拒绝。

图片一旦生成，后续的下载或保存失败都标为不可重试（`retryable: false`），避免同一任务重复付费生成。服务关停或崩溃时正在获取的已生成图片也按此处理；需要的话，请用新的任务重新生成。

切换到 live 之前，请在供应商控制台设置用量上限。

## 协议行为

- **认证**：任务接口要求 `Authorization: Bearer <AGENT_SERVICE_TOKEN>`，缺失或错误返回 401。Token 不接受 URL 参数。
- **幂等**：以 `invocationId`（也就是 `Idempotency-Key`）加输入摘要持久化。
  - 同键同输入：返回同一结果，或同一个 `externalTaskId`。
  - 同键不同输入：返回 409 `IDEMPOTENCY_CONFLICT`。
  - 记录保留 7 天。
- **可重试的失败**（`retryable: true`，如模型 429、5xx、超时）：用同一键重试会重新执行。不可重试的失败会按原样重放。
- **首个受理响应丢失**：重新发送同一请求，会得到同一个受理结果；也可以用 `GET /agents/image/tasks?invocationId=...` 查询。
- **重启恢复**：重启后，未完成的图片任务会自动重新执行，已完成的任务仍可查询。
- **产物下载**：地址是短期签名链接，默认 1 小时有效。每次查询状态都会签发新链接。
- **错误码**：

| HTTP | `error.code`                           | `retryable` |
| ---- | -------------------------------------- | ----------- |
| 400  | `INVALID_REQUEST`（请求外壳错误）      | `false`     |
| 401  | `UNAUTHORIZED`                         | `false`     |
| 404  | `TASK_NOT_FOUND`                       | `false`     |
| 409  | `IDEMPOTENCY_CONFLICT`                 | `false`     |
| 413  | `PAYLOAD_TOO_LARGE`                    | `false`     |
| 415  | `UNSUPPORTED_MEDIA_TYPE`               | `false`     |
| 422  | `INVALID_INPUT`（能力输入错误）        | `false`     |
| 502  | `MODEL_REJECTED` / `MODEL_AUTH_FAILED` | `false`     |
| 503  | `MODEL_UNAVAILABLE` / `MODEL_TIMEOUT`  | `true`      |

## 取消与签名回调（可选）

- **取消**：`POST /agents/image/tasks/:externalTaskId/cancel`（需要 Bearer）。执行中的任务改为 `CANCELLED` 并中止生成；已完成的任务保持原状态。两种情况都返回当前状态，平台随后再查询确认。同步能力返回 409 `NOT_CANCELLABLE`。
- **签名回调**：配置 `PLATFORM_WEBHOOK_URL`（平台开发者中心显示的回调地址）和 `PLATFORM_WEBHOOK_SECRET`（在开发者中心生成，只显示一次）后，图片任务开始执行、成功、失败、取消时，服务会向平台推送签名事件：
  - 请求头 `X-Event-Id`、`X-Timestamp`（UTC 秒）、`X-Signature: v1=<hex>`，签名为 `HMAC-SHA256(密钥, 时间戳 + "." + 事件 ID + "." + 原始请求体)`。
  - 事件 ID 由任务和阶段确定，重投沿用同一 ID；序号按阶段递增。
  - 平台返回 409、429、5xx 或网络失败时，按 1 / 3 / 9 秒退避最多重投 3 次，之后放弃；其他 4xx 不重投。重投状态不持久化，平台会用状态查询兜底。
  - `PLATFORM_WEBHOOK_DELTAS=true` 时额外推送进度片段（`invocation.delta`）。平台只有在 Agent 版本声明“允许展示流式片段”后，才会把片段展示给用户。
  - 同步能力不推送回调。
- 不配置以上两项时，服务行为与之前完全一致，平台照常轮询。

## 注册到平台

1. 部署到你自己的服务器，并配置 HTTPS 域名（例如 `https://agent.example.com`）。
2. 在本地对服务执行契约测试。在平台仓库根目录运行：

   ```bash
   PROVIDER_TOKEN=<AGENT_SERVICE_TOKEN> pnpm provider:contract https://agent.example.com
   ```

   本地 http 地址需要加 `--allow-http`。也可以用 `--token` 传入凭据，但 pnpm 会把完整命令行（含 Token）打印到终端和 CI 日志，因此推荐用环境变量。

3. 在平台开发者中心注册 Agent，填写以下信息：
   - **Endpoint**：
     - 文案：执行地址 `https://agent.example.com/agents/copywriter/tasks`，执行模式 `sync`。
     - 图片：执行地址 `https://agent.example.com/agents/image/tasks`，执行模式 `async`，状态地址模板 `https://agent.example.com/agents/image/tasks/{externalTaskId}`，取消地址模板（可选）`https://agent.example.com/agents/image/tasks/{externalTaskId}/cancel`。
     - 代码：执行地址 `https://agent.example.com/agents/code/tasks`，执行模式 `sync`。
     - 三种能力共用健康检查地址 `https://agent.example.com/health`。
   - **凭据**：认证方式选 Bearer，通过平台凭据流程提交 `AGENT_SERVICE_TOKEN`。
   - **输入 Schema**（与服务端校验一致，不允许其他字段）：
     - 文案：`prompt`（1–4000 字符，必填）、`tone`（≤100 字符）。
     - 图片：`prompt`（1–4000 字符，必填）、`style`（≤200 字符）、`size`（`512x512`、`1024x1024`、`1024x1792`、`1792x1024`）。
     - 代码：`prompt`（1–4000 字符，必填）、`language`（1–40 字符，必填）。
   - **输出 Schema**：`{ text: string, artifacts: array }`。
   - **超时与并发**：建议超时 120 秒，并发不超过 `IMAGE_CONCURRENCY` 与模型额度允许的范围。
4. 通过平台的连通性测试和审核后发布。
