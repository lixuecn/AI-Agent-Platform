# 19 MVP 验收上线与部署交付 — 任务

前置目录：全部 P0 目录（01–18，按 PRD §14 的 P0 范围）完成后执行；TASK-001、TASK-003 可提前搭建。

- [ ] TASK-001 镜像与编排、Nginx
  - 关联：REQ-001；DES-001
  - 前置依赖：[01 TASK-008](../01-project-skeleton/task.md)；[05 TASK-005](../05-agent-provider-service/task.md)
  - 验证：镜像构建与 compose 启动记录、SSE/上传测试。
  - 进度：已提供多阶段镜像、编排及 infra/checks/compose.sh。已验证本机生产依赖打包，待 Linux Docker 构建、Nginx 首事件和 413 验证。
- [ ] TASK-002 出站网络策略
  - 关联：REQ-002；DES-002
  - 前置依赖：TASK-001；[09 TASK-001](../09-agent-gateway/task.md)
  - 验证：metadata 访问验证记录、生产开关启动检查。
  - 进度：API env.spec.ts、Worker production.spec.ts 通过。容器出站探测已编写（私网目标含正向对照与 REJECT 计数，元数据地址只证明被规则拦截），未执行（D06）。
- [ ] TASK-003 CI 流水线
  - 关联：REQ-003；DES-003
  - 前置依赖：TASK-001（镜像构建步骤）；其余步骤可提前
  - 验证：CI 运行记录。
  - 进度：已配置 GitHub Actions。本机冻结安装、构建、lint、typecheck、测试、生产依赖审计通过，远端运行及故障阻断待验。
- [ ] TASK-004 可观测性与告警规则
  - 关联：REQ-004；DES-004
  - 前置依赖：[13 TASK-008](../13-job-dispatch/task.md)、[14 TASK-001](../14-realtime-artifacts/task.md)
  - 验证：`metrics.int-spec.ts`、`promtool` 记录。
  - 进度：API metrics.int-spec.ts 通过，受理后任务和 202 计数增长；队列等待按 17 口径（CR B-I03），凭据被拒含状态查询阶段（CR B-I02）。trace.mjs 按 `--expect` 校验阶段齐全与标识必填、一致（CR 第 1～4 轮），validate.sh 正反样例通过；真实五阶段日志和 promtool 规则校验待验（D08、D09）。
- [ ] TASK-005 OpenAPI、协议与运维文档
  - 关联：REQ-005；DES-005
  - 前置依赖：全部 P0 接口完成
  - 验证：导出一致性检查、按文档部署记录。
  - 进度：pnpm contracts:export、infra/checks/validate.sh 通过，87 路径、97 操作。手册已写，待按文档在干净主机部署。
- [x] TASK-006 备份与恢复演练
  - 关联：REQ-006；DES-006
  - 前置依赖：TASK-001
  - 验证：演练记录。
  - 进度：2026-12-23 infra/checks/drill.sh 通过。空库恢复余额 127，拒绝二次恢复，账户、奖励、结算差异各 0，API 健康检查通过。
  - 证据范围（19 CR B-A01）：本机一次基本数据库恢复演练。样本只有积分余额，没有冻结、结算、奖励记录，三类零差异可能来自空数据；未恢复 Redis AOF、存储卷，不作为全栈灾难恢复的证据（全栈恢复见 D11）。
- [ ] TASK-007 安全、可靠性与性能测试
  - 关联：REQ-007、REQ-008；DES-007
  - 前置依赖：全部 P0 功能完成
  - 验证：测试与压测报告。
  - 进度：越权矩阵 25 个操作通过。50 会话、10 Run 本机直连短测 P95 读取 469 ms、受理 639 ms、事件 445 ms。切换接收方后旧授权被拒绝，重新确认后通过。待 Compose 容量验证。
- [ ] TASK-008 演示脚本与 P0 验收追踪
  - 关联：REQ-009；DES-008
  - 前置依赖：TASK-007
  - 验证：`demo-v2.spec.ts` 通过、追踪矩阵。
  - 进度：Chromium 常规 52 项、demo-v2 和 capacity 通过。已记录 AT-01 至 AT-31。模板与异常由独立用例覆盖，真实模型未验。

## CR 记录

### 第 1 轮（Codex，2026-12-24，范围：本目录未提交改动 + 本地提交 b70232e）— 不通过，已修复（第 2 轮复验 14/16 通过，余项见后续轮次）

b70232e（07/13/14/16 后续修复）：0 严重、3 一般、1 建议；本目录：2 严重、6 一般、4 建议。需要 Docker/Linux 的验收不计为失败（见下方“待 Docker/Linux 环境验收”）。

| 编号 | 问题 | 处理 | 回归证据 |
| --- | --- | --- | --- |
| A-I01 | 恢复与撤销的“并发”测试先撤销完才恢复，事务不重叠 | 新增真实事务竞争：外部事务锁住申请行，按锁等待数确认两个请求依次排队后释放；撤销先 → 恢复 409、服务暂停；恢复先 → 恢复成功、撤销随后暂停；同时发起 4 次无死锁、不处于已发布 | `admin-review.int-spec.ts` 9/9；反向验证：去掉 `FOR SHARE` 后 3 例均失败 |
| A-I02 | b70232e 单独存在时 Web 测试数据仍是旧字段 | 测试数据 `satisfies AdminAgentDetail`，借此清掉 2 个过期字段；修复随本目录提交（b70232e 已在本地，不改写历史） | web 100/100 |
| A-I03 | 未交付正文的可见性被直接定为“不可读”，缺需求依据 | 用户同意保留保守实现作为临时假设；13、16 后续事项改回未完成并写明适用状态与待确认的收费责任；补失败、入库被拒、结果不明三例 | `delivery.int-spec.ts` 20/20 |
| A-S01 | SSE 会话复核慢查询路径缺测试 | 列入 14 后续事项 | — |
| B-S01 | 双层代理下真实客户端 IP 被覆盖，全站共用注册/登录限流 | Nginx 只信任固定 edge 网关 172.29.20.1 转来的 `X-Forwarded-For`，`real_ip_recursive` 取最右侧非受信地址，客户端自填的左侧值不被采用；edge 网段固定；手册写明入口必须设置该头 | API `auth-hardening.int-spec.ts`（TRUST_PROXY=1：两客户端分别计数、左侧伪造无效、登录按地址隔离）；`compose.sh` 增加经 Nginx 的同类验证（待 Docker） |
| B-S02 | 示例服务用模板公开占位令牌在生产也能启动 | 模板令牌置空、`PUBLIC_BASE_URL` 留空；任何环境拒绝已知占位值（含模型配置）；生产要求 https 的 `PUBLIC_BASE_URL`、禁止 `ALLOW_INSECURE_ATTACHMENT_URLS`；本地开发 compose 显式 `NODE_ENV=development` | `agent-provider-service/test/config.test.mjs`（原始模板生产启动失败等 6 例），provider 52/52 |
| B-I01 | 出站检查把“目标没监听”也当成策略生效 | 私网目标（Nginx）：无策略的临时容器能连上（正向对照）→ 业务容器连不上 → 对应网段 REJECT 计数增加；元数据地址只验证后两步（见第 2 轮 R2-I01）；Redis 作为放行对照；修正 `set -e` 下 `!` 不中止的问题 | `bash -n` 通过；实际执行待 Docker |
| B-I02 | 异步任务轮询阶段的 401/403 不计入凭据告警 | Worker 在同步调用与状态查询遭拒时计数 `studio_credential_rejections_total{phase}`，告警改为 `sum(increase(...[5m])) >= 5` | worker `credential-counter.spec.ts`；promtool 待 Docker |
| B-I03 | 队列最老等待把计划延迟算进去 | 队列指标改由 API 输出，复用 17 工作台口径（按实际进入等待的时刻）；Worker 端点不再输出队列样本 | `metrics.int-spec.ts`（十分钟前创建的延迟任务刚到期，等待 < 30 秒） |
| B-I04 | OpenAPI/SSE 导出与运行时不符 | 上传 `file` 必填；签名下载 `exp`/`sig` 必填；`snapshot.required` 控制事件写入 `events.schema.json`，运行事件与控制事件 Schema 移入 contracts 共用 | `metrics.int-spec.ts`（契约断言）、`delivery.int-spec.ts`（实际 SSE 数据按导出 Schema 校验）；重新导出结果稳定 |
| B-I05 | 手册缺首个管理员创建步骤 | 手册新增第 5 步：密码经终端读入、环境变量传入容器执行 `create-admin`；CLI 支持 `ADMIN_PASSWORD` | 文档；容器内执行待 Docker |
| B-I06 | 五阶段日志检查只要有一个阶段就通过 | `trace.mjs --expect async-image/async/sync-image/sync`：缺阶段、jobId/runId/invocationId/nodeId 不一致、缺 requestId/pollNo 均非 0 退出 | `validate.sh`（齐全通过、缺入库失败、jobId 不一致失败） |
| B-A01 | TASK-006 证据范围 | 勾选保留，证据限定为“一次基本数据库恢复演练”，见 TASK-006 | — |
| B-A02 | 授权脚本重置集群级角色密码 | 手册写明恢复必须用独立 PostgreSQL 集群 | 文档 |
| B-A03 | CI 安全与交付证据可增强 | 列入后续事项 | — |
| B-A04 | 编译缓存文件未忽略 | `.gitignore` 增加 `*.tsbuildinfo` | — |

验证（2026-12-24，本机）：`pnpm build` 10/10、`pnpm typecheck` 17/17、`pnpm lint` 17/17；`pnpm test` 全部通过（API 395、worker 143、web 100、tools 136、database 129、gateway 96、contracts 71、governance 22、workflow-engine 20、agent-runtime 13+8 跳过）；`pnpm test:e2e` 52/52；`STUDIO_DEMO=1` demo-v2 + capacity 2/2（P95 读取 413 ms、受理 578 ms、事件 429 ms）；`pnpm test:provider` 52/52；`infra/checks/validate.sh` 通过；`pnpm contracts:export` 重新导出结果不变。

### 第 2 轮（Codex，2026-12-24，范围：第 1 轮修复与回归）— 不通过：16 项中 14 项通过，0 严重、2 一般、3 建议；无新的业务回归

已用满“最多 2 轮”的约定。两项一般问题都是验收脚本的证据缺口，已修复并自验，是否做第 3 轮复验由用户决定。

| 编号 | 问题 | 处理 | 自验证据 |
| --- | --- | --- | --- |
| R2-I01 | 元数据地址拒绝检查缺正向对照 | 按 Codex 给的第二种方案收窄证据声明：CI 主机通常没有元数据服务，这一项只证明“发往 169.254.0.0/16 的连接被本命名空间的 REJECT 规则拦下”，不证明原本可达；`compose.sh` 注释与第 1 轮表格同步改写，真实云主机上的可达性对照并入 D06 | `bash -n` 通过；执行待 Docker |
| R2-I02 | 五阶段日志检查在标识全部缺失（`{undefined}`、全为 null）时仍通过；受理阶段不检查 requestId | 先要求标识为非空字符串再比较一致性：每阶段要有 requestId（受理阶段可取 `req.id`）、jobId、runId，Worker 阶段要有 nodeId；pollNo 须为正整数；正向样例补受理阶段 requestId | `validate.sh` 新增 5 个反向样例（删全部 nodeId、jobId 全 null、受理缺 requestId、pollNo=0、nodeId 不一致）及 `req.id` 回退正例，全部符合预期；反向验证：分别去掉 nodeId 必填、requestId/jobId 必填后 `validate.sh` 失败 |
| R2-S01 | 并发测试统计全库锁等待，失败时不释放持锁事务 | 列入后续事项 | — |
| R2-S02 | 示例服务 Docker 命令未写明生产需要 https；Playwright 的 provider 未显式设 `NODE_ENV` | 列入后续事项 | — |
| R2-S03 | 管理员密码环境变量存续时间可再缩短 | 列入后续事项 | — |

### 第 3 轮（Codex，2026-12-24，用户授权，范围：R2-I01、R2-I02）— 不通过：R2-I01 通过，R2-I02 另有 2 处漏检（已修复，第 4 轮通过）

| 编号 | 问题 | 处理 | 自验证据 |
| --- | --- | --- | --- |
| R3-I01 | `requestId ?? req.id` 回退对所有阶段生效，Worker 日志只有 `req.id` 也能通过 | 回退只用于受理日志（HTTP 请求上下文）；Worker 日志必须自带 requestId | `validate.sh` 对四个 Worker 阶段逐一替换为 `req.id`，均失败，报错“缺少 requestId” |
| R3-I02 | 先按 runId 过滤再做必填校验，多次轮询中缺 runId 的那条被过滤掉 | 重排 `trace.mjs`：先收集目标调用的全部 Worker 记录并逐条校验 requestId/jobId/runId/nodeId/pollNo，再从非空 runId 中要求恰好一个，最后才按 runId 关联受理日志 | `validate.sh` 新增：第二条轮询缺 runId、runId 为 null、首条轮询缺 runId、轮询指向另一 runId 均失败；标识齐全的多次轮询通过；逐个打印报错，确认都是预期原因（不是因 JSON 损坏被跳过）；反向验证：恢复全阶段 `req.id` 回退、或恢复“缺 runId 先过滤”，`validate.sh` 均失败 |

### 第 4 轮（Codex，2026-12-24，用户授权，范围：R3-I01、R3-I02）— 通过

两项均关闭，范围内无新问题或回归。Codex 独立构造 28 个变异与正向场景（四个 Worker 阶段只给 req.id、多次轮询中任一条 runId 缺失/null/空串/指向其他 Run、pollNo 各类非法值、四种 `--expect` 正例），退出码、报错与输出阶段全部符合预期；`validate.sh` 日志段在 bash 与 sh 下均输出 `trace ok`。

本目录 CR 至此收口：第 1 轮 16 项、第 2～3 轮新增 4 项全部关闭或转入后续事项。TASK-001～005、007、008 仍依赖下方 Docker/Linux 验收，保持未勾选。

### 待 Docker/Linux 环境验收（不计为本机失败）

D01 镜像构建；D02 生产依赖加载（Prisma、sharp、argon2）；D03 Compose 冷启动与非 root、卷写入；D04 Nginx 配置加载、SPA、安全头、413；D05 SSE 首事件、长连接与双层代理真实客户端 IP；D06 出站策略（`compose.sh` 新增的对照与计数；真实云主机上元数据地址的可达性对照）；D07 示例服务独立部署；D08 Prometheus 抓取与 `promtool check config/rules`；D09 真实异步图片任务五阶段日志（`trace.mjs --expect async-image`）；D10 Compose 下 50 会话容量；D11 数据库、Redis AOF、存储卷一致性恢复与升级回滚；D12 GitHub Actions 远端运行与故障阻断。

### 后续事项

- [ ] 并发测试加固（R2-S01）：用 `pg_blocking_pids()` 只统计被持锁事务阻塞的会话；断言失败时在 `finally` 中释放外部事务并回收请求。
- [ ] 示例服务环境说明（R2-S02）：README 的 Docker 命令前写明生产模式需要 https 的 `PUBLIC_BASE_URL`；Playwright 启动 provider 时显式 `NODE_ENV=test`。
- [ ] 首个管理员密码（R2-S03）：用子 Shell 限定 `ADMIN_PASSWORD` 生命周期，或改为从标准输入读取。
- [ ] CI 增强（B-A03）：恢复演练独立 Job、容量测试固定执行环境、第三方 Actions 固定到提交、provider 临时目录清理、保存 Compose 校验与镜像摘要、promtool 日志。
- [ ] 管理员告警（18）的“凭据鉴权失败”仍按调用记录的 401/403 统计，不含状态查询阶段；Prometheus 告警已覆盖。若要在管理后台也覆盖，需要持久化状态查询的凭据被拒事件。去处：[26](../26-analytics-admin-ops/task.md)。

详见[部署手册](../../infra/docs/README.md)与[验收矩阵](../../infra/docs/acceptance-matrix.md)。未勾选项包括已实现但未完成环境验收的任务。
