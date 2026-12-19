# 14 测试上线与部署交付 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 部署：Docker Compose、反向代理、CI/CD；可观测性：结构化日志、Tracing、指标监控（来源：PRD §7.1）。
- 非功能目标：API P95 ≤ 500 ms、受理 P95 ≤ 1 s、事件 P95 ≤ 2 s、50 在线/10 并发 Run；Redis 持久化与 noeviction；管理员队列 UI 不暴露公网；备份与恢复演练（来源：PRD §10）。
- 交付物：源代码、迁移、环境变量模板、OpenAPI、配置/工作流/事件 schema、测试结果、部署与运维文档、演示（来源：PRD §14）。
- 可复用模块：01 的 `infra/docker-compose.yml`、`.env.example`、测试设施；02 的 Zod schema（contracts）；07/08 的 Worker 与 SSE；全部目录的集成与 E2E 测试。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）；新增 `pnpm test:security`、`pnpm perf`（本目录约定）。

## 设计项

- [ ] DES-001 镜像与编排（关联 REQ-001.01、REQ-001.02）
  - 实现方案：`infra/docker/api.Dockerfile`、`worker.Dockerfile`：阶段 1 `turbo prune <app> --docker` → 阶段 2 `pnpm install --frozen-lockfile` + `turbo build --filter=<app>` → 阶段 3 `pnpm deploy --filter=<app> --prod /out`，运行镜像 `node:22-slim`，`USER node`，`HEALTHCHECK`（api 调用健康接口；worker 检查心跳文件时间戳，worker 每 10 秒写 `/tmp/worker-alive`）。`web.Dockerfile`：构建静态文件后复制到 `nginx:stable-alpine`。`docker-compose.prod.yml`：`migrate` 服务执行 `prisma migrate deploy && node seed`，`api`/`worker` `depends_on: migrate: condition: service_completed_successfully`；postgres/redis 命名卷；redis `--appendonly yes --maxmemory-policy noeviction`；只有 nginx 暴露端口。
  - 涉及文件：`infra/docker/{api.Dockerfile,worker.Dockerfile,web.Dockerfile}`、`infra/docker-compose.prod.yml`、`.dockerignore`、`apps/worker/src/health/alive-file.ts`（均新增）。
  - 接口与数据变化：无。
  - 验证方式：`scripts/smoke-compose.sh`：构建 → `docker compose up -d` → 轮询健康接口 → 运行 E2E 冒烟（模拟模型）→ `down -v`。本机无 Docker 时在 CI 中执行，并在报告中注明。
  - 完成证据：待开发
- [ ] DES-002 Nginx（关联 REQ-001.03）
  - 实现方案：`infra/nginx/default.conf`：`location / { try_files $uri /index.html; }`，`location = /index.html { add_header Cache-Control no-store; }`，`location /assets/ { expires 1y; }`；`location /api/ { proxy_pass http://api:3000; client_max_body_size 12m; }`；`location ~ ^/api/v1/runs/[^/]+/events$ { proxy_buffering off; proxy_cache off; proxy_read_timeout 3600s; proxy_http_version 1.1; proxy_set_header Connection ''; }`；安全头 `add_header ... always`；`/metrics` 与管理工具路径 `deny all`。
  - 涉及文件：`infra/nginx/default.conf`（新增）。
  - 接口与数据变化：无。
  - 验证方式：smoke 脚本中通过 Nginx 订阅 SSE 测量首事件延迟；上传 13 MB 断言 413。
  - 完成证据：待开发
- [ ] DES-003 CI（关联 REQ-002、REQ-006.04）
  - 实现方案：`.github/workflows/ci.yml`：`services: postgres:16, redis:7`；步骤：pnpm 缓存 → `pnpm install --frozen-lockfile` → `pnpm lint` → `pnpm typecheck` → `pnpm db:deploy`（测试库）→ `pnpm test` → `pnpm exec playwright install --with-deps chromium` → `pnpm test:e2e` → `pnpm test:security` → `pnpm audit --prod --audit-level high`（忽略清单 `audit-ignore.json`）→ OpenAPI 一致性检查 → `docker build` 三个镜像 → 上传测试报告。
  - 涉及文件：`.github/workflows/ci.yml`、`audit-ignore.json`（新增）。
  - 接口与数据变化：无。
  - 验证方式：CI 运行记录（链接写入完成证据）。
  - 完成证据：待开发
- [ ] DES-004 指标与告警规则（关联 REQ-003）
  - 实现方案：`prom-client`；api 中间件记录 `http_request_duration_seconds{route,method,status}`；worker 每 15 秒采集 `bullmq_queue_waiting{queue}`、`outbox_pending_total`，执行时记录 `run_terminal_total{status,error_code}`、`llm_tokens_total{provider,model,direction}`、`credits_consumed_total`；api/worker 各自在内网端口（9100/9101）暴露 `/metrics`。pino 日志在 Worker 中用 `logger.child({runId, nodeId})`。`infra/prometheus/alerts.yml` 规则示例。
  - 涉及文件：`apps/api/src/metrics/*`、`apps/worker/src/metrics/*`、`infra/prometheus/{prometheus.yml,alerts.yml}`（新增）。
  - 接口与数据变化：内网 `/metrics`。
  - 验证方式：`metrics.int-spec.ts`（执行任务后指标增长）；`promtool check rules`（CI，无 promtool 时用 Docker 镜像）。
  - 完成证据：待开发
- [ ] DES-005 OpenAPI 与协议 schema（关联 REQ-004.01、REQ-004.02）
  - 实现方案：`@asteasolutions/zod-to-openapi`：在 contracts 中为请求/响应 schema 注册路由元数据（集中在 `packages/contracts/src/openapi/registry.ts`），`apps/api/scripts/export-openapi.ts` 生成 `apps/api/openapi.json`；开发环境用 `swagger-ui-express` 挂载 `/api/v1/docs`。`scripts/export-schemas.ts` 用 `zod-to-json-schema` 导出 `schemas/{agent-config,tool-definition,workflow,run-event}.schema.json`。CI：重新导出后 `git diff --exit-code`。
  - 涉及文件：`packages/contracts/src/openapi/registry.ts`、`apps/api/scripts/export-openapi.ts`、`apps/api/src/docs/docs.module.ts`、`scripts/export-schemas.ts`、`schemas/*.schema.json`、`apps/api/openapi.json`（新增）。
  - 接口与数据变化：开发环境 `/api/v1/docs`。
  - 验证方式：导出成功；CI 一致性检查。
  - 完成证据：待开发
- [ ] DES-006 运维文档与备份恢复（关联 REQ-004.03、REQ-005）
  - 实现方案：`infra/docs/DEPLOY.md`（前置条件、环境变量表、首次部署、升级（先迁移后滚动）、回滚（镜像标签回退 + 迁移向后兼容要求））、`infra/docs/RUNBOOK.md`（故障处理步骤与相关查询/指标）、`infra/docs/BACKUP.md`；`infra/scripts/backup.sh`（`pg_dump -Fc`，保留 7 份）、`restore.sh`（`pg_restore` 到新库 → 运行对账脚本 `pnpm --filter api reconcile`）；演练记录模板 `infra/docs/DRILL-LOG.md`。
  - 涉及文件：上述文件（均新增）、`apps/api/src/cli/reconcile.ts`（新增）。
  - 接口与数据变化：无。
  - 验证方式：本机（brew PostgreSQL）执行一次备份恢复演练并写入演练记录；按 DEPLOY.md 在 CI 冒烟中执行。
  - 完成证据：待开发
- [ ] DES-007 安全、并发与性能测试（关联 REQ-006.01–REQ-006.03、REQ-007）
  - 实现方案：`apps/api/test/security/idor.int-spec.ts`：维护“按 ID 访问的路由清单”（并用 Nest 路由表自动比对，新增路由未加入清单时测试失败），为每个路由用用户 B 的会话请求用户 A 的资源断言 404；`prompt-injection.int-spec.ts`（模拟模型脚本生成越权工具调用、工具结果中嵌入指令）；`credits-race.int-spec.ts`（并发创建 50 个任务、重复验收、重复投递、kill Worker 后对账）。性能：`perf/` 下 `autocannon` 脚本（主要查询、创建任务）与 SSE 延迟脚本，`pnpm perf` 输出 Markdown 报告到 `perf/reports/<date>.md`。
  - 涉及文件：`apps/api/test/security/*`、`perf/*`（新增）、根 `package.json`（修改脚本）。
  - 接口与数据变化：无。
  - 验证方式：`pnpm test:security` 通过；`pnpm perf` 报告。
  - 完成证据：待开发
- [ ] DES-008 演示数据与演示用例（关联 REQ-008）
  - 实现方案：`packages/database/prisma/seed/demo.ts`（`SEED_DEMO=true` 时执行：演示用户 + 2000 积分 + 示例任务）；`apps/web/e2e/demo-path.spec.ts` 覆盖演示路径，模拟模型脚本中包含一次 429（触发重试）与一次取消。真实模型演示步骤写入 `infra/docs/DEMO.md`。
  - 涉及文件：上述文件（均新增）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/demo-path.spec.ts`；真实模型演示记录（需密钥）。
  - 完成证据：待开发

## 待确认项

1. **PRD 之外的依赖与工具**：GitHub Actions、prom-client、@asteasolutions/zod-to-openapi、swagger-ui-express、autocannon、promtool。
2. 本机没有 Docker：镜像构建与 compose 冒烟只能在 CI（或安装 Docker 后）执行。
3. 文档位置、监控范围：同 requirements.md。
