# 19 MVP 验收上线与部署交付 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 部署：Docker Compose + 反向代理；模块化单体 + 独立 Worker/出站边界（来源：PRD §7.1）。
- 现有：`infra/docker-compose.yml`（开发：PostgreSQL、Redis）；本机开发用 Postgres.app 与源码 Redis（来源：01 实现、[[pitfall-local-env-macos26]] 记忆）。
- 原生依赖：sharp 预编译二进制需与镜像平台一致（linux/amd64 或 arm64，alpine 使用 musl 版本）（来源：04 设计）。
- provider：05 的 Dockerfile 与契约测试工具（来源：05 设计）。
- 测试命令：`pnpm test`、`pnpm test:e2e`、`pnpm provider:contract`（来源：根 `package.json`、05）。

## 设计项

- [ ] DES-001 镜像与编排（关联 REQ-001）
  - 实现方案：`apps/api/Dockerfile`、`apps/worker/Dockerfile`（`pnpm deploy --prod` 产出独立目录，非 root）、`apps/web/Dockerfile`（Vite 构建 + Nginx）；`infra/docker-compose.prod.yml`、`infra/nginx/default.conf`；migrate 服务执行 `db:deploy` + 根 `db:seed`。
  - 涉及文件：上述文件（新增）。
  - 接口与数据变化：无。
  - 验证方式：镜像构建与 compose 启动记录；Nginx SSE 与上传测试脚本。
  - 完成证据：待开发
- [ ] DES-002 出站网络策略（关联 REQ-002）
  - 实现方案：compose 网络划分（`internal`：postgres/redis/api/worker；`egress`：仅 worker/api 经出口代理）；示例 Squid/Envoy 出口代理配置阻断私网与 metadata；`env.ts` 生产模式检查放行开关。
  - 涉及文件：`infra/egress/*`、`docker-compose.prod.yml`、`apps/api/src/config/env.ts`（修改）。
  - 接口与数据变化：无。
  - 验证方式：容器内访问 metadata 的验证脚本与输出记录。
  - 完成证据：待开发
- [ ] DES-003 CI（关联 REQ-003）
  - 实现方案：`.github/workflows/ci.yml`（services: postgres、redis；步骤见 requirements.md；provider 契约测试启动 05 mock 服务）。
  - 涉及文件：`.github/workflows/ci.yml`（新增）。
  - 接口与数据变化：无。
  - 验证方式：CI 运行记录。
  - 完成证据：待开发
- [ ] DES-004 可观测性（关联 REQ-004）
  - 实现方案：`prom-client` 指标（api/worker 内网端口）；日志上下文（AsyncLocalStorage 传递 requestId/jobId/runId/nodeId/invocationId）；`infra/monitoring/rules.yml`。
  - 涉及文件：`apps/api/src/infra/metrics.*`、`apps/worker/src/infra/metrics.*`、`infra/monitoring/*`（新增）。
  - 接口与数据变化：内网 `/metrics`。
  - 验证方式：`metrics.int-spec.ts`；`promtool check rules` 记录。
  - 完成证据：待开发
- [ ] DES-005 文档与协议导出（关联 REQ-005）
  - 实现方案：`@nestjs/swagger` 或基于 Zod 契约生成 OpenAPI（与 Nest 12 ESM 兼容性实施时验证）；导出脚本与 CI 一致性检查；`infra/docs/*.md`。
  - 涉及文件：`apps/api/scripts/export-openapi.ts`、`infra/docs/*`（新增）。
  - 接口与数据变化：开发环境 `/api/v1/docs`。
  - 验证方式：导出一致性检查；按文档部署记录。
  - 完成证据：待开发
- [ ] DES-006 备份恢复（关联 REQ-006）
  - 实现方案：`infra/backup/{backup.sh,restore.sh}`、演练记录模板。
  - 涉及文件：`infra/backup/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：演练记录。
  - 完成证据：待开发
- [ ] DES-007 安全、可靠性与性能测试（关联 REQ-007、REQ-008）
  - 实现方案：`apps/api/test/security/*`（越权矩阵自动遍历路由表）、`packages/agent-gateway/test/ssrf-matrix.spec.ts`（扩充）、`apps/worker/test/reliability/*`（崩溃、重放、并发）、`perf/*.k6.js`（k6，需确认）。
  - 涉及文件：上述测试与脚本（新增）。
  - 接口与数据变化：无。
  - 验证方式：测试运行与压测报告。
  - 完成证据：待开发
- [ ] DES-008 演示与验收追踪（关联 REQ-009）
  - 实现方案：演示种子 `prisma/seed-demo.ts`；`apps/web/e2e/demo-v2.spec.ts`；`infra/docs/acceptance-matrix.md`（AT 编号 → 测试文件 → 结果）。
  - 涉及文件：上述文件（新增）。
  - 接口与数据变化：无。
  - 验证方式：演示用例通过与矩阵记录。
  - 完成证据：待开发

## 待确认项

1. `prom-client`、k6、出口代理（Squid/Envoy）为新增依赖或工具，需确认。
2. 见 requirements.md 待确认项。
