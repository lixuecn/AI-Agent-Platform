# Agent Studio 单机交付手册

从仓库根目录执行。需要 Linux Docker Engine、Compose v2（支持 --wait）、可用的 iptables 与独立子网 172.29.19.0/24。预留宿主回环 8080，域名与证书由入口代理管理。先在隔离主机运行 `infra/checks/compose.sh`，它创建独立项目并在退出时销毁其测试卷。实际验证状态见[验收记录](acceptance-matrix.md)。

## 首次部署

1. 设置 `umask 077`，执行 `cp -n infra/.env.example infra/.env`。通过密钥管理系统填写，限制文件权限为 600。POSTGRES_PASSWORD、RUNTIME_PASSWORD、REDIS_PASSWORD 各用独立的 `openssl rand -hex 32`，CREDENTIALS_MASTER_KEY 用 `openssl rand -base64 32`，异地加密托管。已有库沿用原主密钥。WEB_BASE_URL 填无尾斜杠的外部 HTTPS 源，SMTP_URL 填 smtps URL（465，凭据需 URL 编码），SMTP_RELAY_IP 填对应获批公网 IPv4，MAIL_FROM 填发件地址。避免在共享终端输出 Compose 展开配置。
2. 入口只开放 HTTPS，将原始 Host 透传至 127.0.0.1:8080，关闭事件流缓冲，读取超时至少一小时，允许 12 MiB 请求。入口必须设置 `X-Forwarded-For`（以 `$remote_addr` 覆盖，或追加到末尾），否则所有用户共用注册、登录限流额度。内层 Nginx 只信任 edge 网络网关 172.29.20.1（宿主回环 8080 的来源）转来的该头，取最右侧非受信地址作为客户端地址，客户端自填的值不被采用；`compose.sh` 会验证两个来源分别限流、伪造的左侧地址无效。edge 网段 172.29.20.0/24 须空闲，变更时同步修改 `infra/nginx/default.conf`。
3. **先停止所有旧版本写入**，包括定时任务和 Worker。备份后再迁移。下列函数仅在当前 shell 有效。

```bash
studio_compose() { docker compose --env-file infra/.env -f infra/docker-compose.prod.yml "$@"; }
studio_compose config -q
studio_compose build
studio_compose --profile monitoring up -d --wait --wait-timeout 240
studio_compose ps -a
studio_compose logs migrate
curl -fsS http://127.0.0.1:8080/api/v1/health
```

4. migrate 必须以 0 退出。它依次执行迁移、种子、工具同步和角色校验。任何 DEVELOPER 没有 APPROVED 档案均阻断，按审核记录整改后重跑。应用只用 studio_runtime，确认无额外角色继承、表所有权、TRUNCATE 或 DDL 权限，防止绕过追加式触发器。postgres 账号仅用于运维和迁移。
5. 首次部署创建管理员（种子不建管理员，注册也不能获得管理员）。密码从终端读入、经环境变量传入容器，不出现在命令行与历史中；完成后清除变量：

```bash
read -rs ADMIN_PASSWORD && export ADMIN_PASSWORD   # 至少 8 位，含字母与数字
studio_compose exec -T -e ADMIN_PASSWORD api node dist/cli/create-admin.js --email ops@example.com
unset ADMIN_PASSWORD
```

   输出“已创建管理员”后，在浏览器以该账号登录，确认主导航出现“管理后台”。邮箱已被注册时命令拒绝执行；确认账号归属后才可加 `--promote-existing`（重置密码并撤销其会话）。

6. 检查 API、Worker、Redis、数据库、网络守卫及 Nginx 健康，外部域名健康返回 200。确认邮件、登录、上传、验收与出账，检查两个抓取目标和告警接收端。核对 [AT 矩阵](acceptance-matrix.md) 未完成项后再决定开放流量。宿主重启后重新执行上述 up 与健康检查，应用采用 on-failure，避免绕过网络守卫的启动检查。

出站由 api-net、worker-net 各自的网络命名空间限制，仅守卫容器有 NET_ADMIN。保留回环、已建立连接和指定数据库、Redis，拒绝私网、保留网段与 metadata，关闭 IPv6，外部仅允许 TCP 443 及 API 指定邮件中继。业务端仍须通过 SafeHttpClient 验证域名和目标。变更子网时同步修改 policy.sh。生产禁止 AGENT_ALLOW_INSECURE_ENDPOINTS、VERIFICATION_STUB_FILE。变更守卫时停止并重建对应应用，重新验证网络隔离。数据库、队列和 9090 无宿主映射。

## 独立部署服务方

在独立主机执行 `cp -n agent-provider-service/.env.example agent-provider-service/.env`，设置独立随机 AGENT_SERVICE_TOKEN、PUBLIC_BASE_URL（外部 HTTPS 源）、MODEL_MODE=mock。仅将平台调用令牌通过凭据页面提交。服务方单独持有模型密钥，不挂载平台卷。入口将 HTTPS 转发到回环 3005。

```bash
docker compose -f infra/docker-compose.provider.yml up -d --build --wait
curl -fsS http://127.0.0.1:3005/health
# 在装有 Node 22、pnpm 10 且已构建工作区的验证机上，安全注入 PROVIDER_TOKEN
pnpm provider:contract https://agent.example.com
```

替换为实际域名。按[服务方示例](../../agent-provider-service/README.md)验证域名、登记三个端点、测试并送审。真实验收由服务方授权费用后改为 live，设置 MODEL_BASE_URL、MODEL_API_KEY、MODEL_ID、IMAGE_MODEL_ID，重建服务。各发一个文本和图片任务，核实非模拟回复及图片下载，记录版本、调用 ID、时间和验收结果，禁止保存密钥、签名链接和正文。

## 协议与排障

- 开发环境 GET /api/v1/docs 或查看 [OpenAPI 3.1](openapi.json)。执行 `pnpm build && pnpm contracts:export && infra/checks/validate.sh` 后检查导出差异。描述路由、参数、Zod 请求与响应状态，未逐一生成响应体类型。
- [外部协议 Schema](../../packages/contracts/schemas/agent-protocol) 覆盖请求、健康、成功、失败、异步状态和兼容接口。Bearer 认证下 POST /agents/copywriter/tasks 或 /agents/code/tasks 同步返回 200，/agents/image/tasks 返回 202 后保存 externalTaskId 并 GET /agents/image/tasks/{externalTaskId}。结果不明时先核对，禁止换键盲重发。
- 同域登录后 GET /api/v1/runs/{id}/events，按 [事件 Schema](events.schema.json) 解析 data，按 sequence 去重，断线携带 Last-Event-ID 或 after。收到 snapshot.required 时重新读取 Run 快照，再从快照序号续接。[工作流定义](workflow.schema.json) 用于校验模板。
- Prometheus 每 15 秒抓取两个内网目标。[规则](../monitoring/rules.yml) 需要接入部署方 Alertmanager 才会通知值班人。使用 `studio_compose logs --no-log-prefix --since 1h api worker | node infra/checks/trace.mjs "$INVOCATION_ID" --expect async-image` 关联受理与调用：按任务类型选 `async-image`（五阶段）、`async`、`sync-image`、`sync`，缺阶段或 jobId/runId/invocationId 关联不一致时以非 0 退出并列出原因。受理时尚无调用 ID，按 runId 回查。请求、派发、轮询各有自己的请求上下文。凭据被拒告警按 Worker 的 `studio_credential_rejections_total`（同步调用与状态查询）计算；队列积压 `studio_queue_*` 由 API 端点按实际进入等待的时刻输出，计划延迟不计入。
- 队列或 Outbox 积压先核查 Redis 内存、最老等待、租约、Worker 健康与错误原因。修复后按原事件键恢复，禁止清库。服务离线时暂停分配，核实证书、DNS、出口与健康探测，通过复测再恢复。未知结果升高时按外部任务 ID 核对，保留冻结并转人工处理无法确认的调用。
- 对账异常时暂停相关结算，保存冻结、流水、奖励和调用记录，复核后走审计流程。鉴权失败激增或泄露时立即停用服务，在服务方撤销令牌，同时撤销平台凭据，排查访问日志，生成新令牌、更新凭据、复测后恢复。主密钥泄露需隔离环境并轮换受影响的所有服务凭据，不能直接替换主密钥后继续读旧密文。

## 备份、恢复、升级

在受控运维环境使用 PostgreSQL 16 客户端和受限 PGPASSFILE，指定 PGHOST、PGPORT、PGUSER、PGDATABASE=studio、BACKUP_DIR（独立加密目录）。默认库未发布端口，可在 postgres 容器内执行以下示例，每日由宿主调度一次，归档成功后复制到异地受控存储，检查退出码和最新日期。

```bash
studio_compose exec -T -e PGUSER=postgres -e PGDATABASE=studio -e BACKUP_DIR=/var/lib/postgresql/data/studio-backups postgres sh < infra/backup/backup.sh
studio_compose cp postgres:/var/lib/postgresql/data/studio-backups/. "$BACKUP_DIR/"
```

脚本保留最近 7 个 UTC 日期，同日覆盖。异地目录独立设置生命周期。Redis 开启 AOF 与 noeviction，停写后快照整个 cache 卷（含多段 AOF），连同 storage 卷、服务方 data 卷和配置版本分别加密归档。使用对象存储时启用版本保留和跨账户复制，核对对象清单与校验和。主密钥另行托管。

在隔离恢复环境预建空库，使用对应归档与数据库管理员连接。禁止指向生产，重放前停止所有消费者。恢复必须使用**独立的 PostgreSQL 集群**：授权脚本固定使用 `studio_runtime`，PostgreSQL 角色作用于整个集群，存在时会重置其密码——在与其他数据库共用的集群里执行，会改掉正在使用该角色的库的连接密码（19 CR B-A02）。

```bash
export PGDATABASE=studio_restore
createdb "$PGDATABASE"
infra/backup/restore.sh "$BACKUP_DIR/studio-YYYYMMDD.dump"
# DATABASE_URL 指向该恢复库的管理员连接，RUNTIME_PASSWORD 使用隔离随机值
node packages/database/scripts/grant-runtime.mjs
# 将 DATABASE_URL 切换为恢复库的 studio_runtime 连接
node packages/database/scripts/check-restore.mjs
```

核验余额、冻结和奖励差异均为零，恢复同一时间点的文件与队列，在隔离网络启动 API，检查健康和下载，核对未决调用后再启 Worker。记录日期、版本、归档校验和、耗时、差异与负责人。自动演练用 `pnpm build && infra/checks/drill.sh`，要求非 root 且 PATH 包含 PostgreSQL 和 Redis 二进制，端口 35419、36419、33119 空闲。临时目录含敏感数据，演练后安全清理。

升级前保留镜像摘要与环境版本，入口维护、排空调用、停写并做一致性备份，再按首次部署流程升级。若失败，保持停写。仅在旧代码兼容当前表结构时回退镜像，否则恢复升级前全套快照到隔离实例，复核升级期间的外部结果及账务后切换。不得删除生产卷或直接重复派单。
