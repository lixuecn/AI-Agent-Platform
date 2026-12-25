# 19 MVP 验收上线与部署交付 — 设计

## 技术背景

> 按根 AGENTS.md 协作，验收结果见[追踪矩阵](../../infra/docs/acceptance-matrix.md)。

- 部署：Docker Compose + 反向代理；模块化单体 + 独立 Worker/出站边界（来源：PRD §7.1）。
- 现有：`infra/docker-compose.yml`（开发：PostgreSQL、Redis）；本机开发用 Postgres.app 与源码 Redis（来源：01 实现、[[pitfall-local-env-macos26]] 记忆）。
- 原生依赖：sharp 预编译二进制需与镜像平台一致（linux/amd64 或 arm64，alpine 使用 musl 版本）（来源：04 设计）。
- provider：05 的 Dockerfile 与契约测试工具（来源：05 设计）。
- 测试命令：`pnpm test`、`pnpm test:e2e`、`pnpm provider:contract`（来源：根 `package.json`、05）。

## 设计项

- [ ] DES-001 镜像与编排（关联 REQ-001）
  - 实现方案：共用 infra/Dockerfile 的 api、worker、web 和 migrate 目标，Node 22 Debian 构建原生模块，pnpm deploy --legacy --prod 提取运行依赖。Compose 先完成迁移、种子和运行角色校验。
  - 涉及文件：上述文件（新增）。
  - 接口与数据变化：无。
  - 验证方式：镜像构建与 compose 启动记录；Nginx SSE 与上传测试脚本。
  - 验证记录：已提供多阶段镜像、编排及 infra/checks/compose.sh。已验证本机生产依赖打包，待 Linux Docker 构建、Nginx 首事件和 413 验证。
- [ ] DES-002 出站网络策略（关联 REQ-002）
  - 实现方案：API 与 Worker 各自共享独立守卫的网络命名空间，守卫用 iptables 限制出站，业务进程移除所有能力。Provider 独立编排。生产启动拒绝不安全开关。
  - 涉及文件：`infra/egress/*`、`docker-compose.prod.yml`、`apps/api/src/config/env.ts`（修改）。
  - 接口与数据变化：无。
  - 验证方式：容器内访问 metadata 的验证脚本与输出记录。
  - 验证记录：API env.spec.ts、Worker production.spec.ts 通过。容器 metadata 拒绝探测已编写，未执行。
- [ ] DES-003 CI（关联 REQ-003）
  - 实现方案：`.github/workflows/ci.yml`（services: postgres、redis；步骤见 requirements.md；provider 契约测试启动 05 mock 服务）。
  - 涉及文件：`.github/workflows/ci.yml`（新增）。
  - 接口与数据变化：无。
  - 验证方式：CI 运行记录。
  - 验证记录：已配置 GitHub Actions。本机冻结安装、构建、lint、typecheck、测试、生产依赖审计通过，远端运行及故障阻断待验。
- [ ] DES-004 可观测性（关联 REQ-004）
  - 实现方案：原生 HTTP 内网端点输出 Prometheus 文本，数据库聚合及 BullMQ 队列采样，Pino 显式传递执行标识。受理先于调用，infra/checks/trace.mjs 经 runId 回查受理，非请求类后台日志不保证有 requestId。
  - 涉及文件：`apps/api/src/infra/metrics.*`、`apps/worker/src/infra/metrics.*`、`infra/monitoring/*`（新增）。
  - 接口与数据变化：内网 `/metrics`。
  - 验证方式：`metrics.int-spec.ts`；`promtool check rules` 记录。
  - 验证记录：API metrics.int-spec.ts 通过，受理后任务和 202 计数增长。trace.mjs 样例关联通过，真实五阶段日志和 promtool 规则校验待验。
- [ ] DES-005 文档与协议导出（关联 REQ-005）
  - 实现方案：遍历 Nest 生产路由元数据，使用 Zod 生成请求 Schema，导出 OpenAPI 3.1 与事件、工作流 Schema，CI 检查差异。响应描述以状态码为主。
  - 涉及文件：`apps/api/scripts/export-openapi.mjs`、`infra/docs/*`（新增）。
  - 接口与数据变化：开发环境 `/api/v1/docs`。
  - 验证方式：导出一致性检查；按文档部署记录。
  - 验证记录：pnpm contracts:export、infra/checks/validate.sh 通过，87 路径、97 操作。手册已写，待按文档在干净主机部署。
- [x] DES-006 备份恢复（关联 REQ-006）
  - 实现方案：PostgreSQL 自定义格式归档与空库校验，infra/checks/drill.sh 使用独立临时集群，演练步骤与记录见 infra/docs。
  - 涉及文件：`infra/backup/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：演练记录。
  - 验证记录：2026-12-23 infra/checks/drill.sh 通过。空库恢复余额 127，拒绝二次恢复，账户、奖励、结算差异各 0，API 健康检查通过。证据范围仅限一次基本数据库恢复演练（CR B-A01）；恢复须使用独立 PostgreSQL 集群（CR B-A02）。
- [ ] DES-007 安全、可靠性与性能测试（关联 REQ-007、REQ-008）
  - 实现方案：API ownership-matrix.int-spec.ts 遍历对象操作，复用网关 ssrf、Worker execution 和租约集成测试。Playwright capacity.spec.ts 创建独立会话并采集并发读取、受理与事件样本。
  - 涉及文件：上述测试与脚本（新增）。
  - 接口与数据变化：无。
  - 验证方式：测试运行与压测报告。
  - 验证记录：越权矩阵 25 个操作通过。50 会话、10 Run 本机直连短测 P95 读取 469 ms、受理 639 ms、事件 445 ms。切换接收方后旧授权被拒绝，重新确认后通过。待 Compose 容量验证。
- [ ] DES-008 演示与验收追踪（关联 REQ-009）
  - 实现方案：Web demo-v2.spec.ts 动态创建测试角色和积分，在独立测试环境运行。复用 workflow-template、run-realtime 和 Worker 故障注入用例，infra/docs/acceptance-matrix.md 记录 P0 覆盖。
  - 涉及文件：上述文件（新增）。
  - 接口与数据变化：无。
  - 验证方式：演示用例通过与矩阵记录。
  - 验证记录：Chromium 常规 52 项、demo-v2 和 capacity 通过。已记录 AT-01 至 AT-31。模板与异常由独立用例覆盖，真实模型未验。

## CR 结论

2026-12-24 Codex 共 4 轮（第 3、4 轮经用户授权），第 4 轮通过；问题与处理见 [task.md](task.md) 的“CR 记录”。设计层面的调整：
- 真实客户端地址：Nginx 只信任固定 edge 网关（172.29.20.1）转来的 `X-Forwarded-For`，`real_ip_recursive` 取最右侧非受信地址；API 保持 `TRUST_PROXY=1`。
- 队列指标改由 API 按 17 工作台口径输出；Worker 只输出凭据被拒计数（含状态查询阶段），告警按 `increase` 汇总。
- 示例服务在生产模式拒绝占位令牌、非 https 地址与不安全附件开关。
- OpenAPI 与 `events.schema.json` 由 contracts 中运行时共用的 Schema 导出（含 `snapshot.required`）。
- 日志串联检查按 `--expect` 要求阶段齐全，标识必填且一致。

## 待确认项

1. 当前实现不依赖 prom-client、k6 或出口代理，部署主机需要允许守卫容器使用 NET_ADMIN。
2. 见 requirements.md 待确认项。
