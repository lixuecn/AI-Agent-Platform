# AGENTS.md

## 项目简介

**Agent Studio / Agent Marketplace**：AI Agent 服务市场与分布式任务调度平台，不含 Web3。需求基线是 [docs/AI-Agent-Marketplace-PRD.md](docs/AI-Agent-Marketplace-PRD.md)（PRD V2.0）。

- **服务方**：独立部署自己的 Agent HTTP 服务，按 Marketplace HTTP v1 协议（PRD §8）在平台注册。
- **平台**：负责接入验证、发现、匹配、调度（BullMQ）、服务治理、积分结算与成果验收。
- **用户**：发布 Job 或直接调用 Agent，用虚拟积分支付；成果经验收后结算。
- 平台托管 Agent 是 P2，非核心。外部模型密钥由服务方自行保管，平台只持有调用服务方的访问凭据。

## 目录结构

| 路径                       | 说明                                                                      |
| -------------------------- | ------------------------------------------------------------------------- |
| `apps/api`                 | NestJS 12 后端（ESM），提供 REST 接口、认证、积分、工具网关等             |
| `apps/web`                 | React 19 + Vite 8 + Ant Design 6 前端                                     |
| `apps/worker`              | BullMQ 任务消费进程                                                       |
| `packages/contracts`       | Zod 4 共享契约：DTO、协议 Schema、Provider 契约测试工具                   |
| `packages/database`        | Prisma 7（`@prisma/adapter-pg`），包含 schema、迁移和种子数据             |
| `packages/tools`           | 平台工具注册与执行（sharp 图片处理、SSRF 防护）                           |
| `packages/agent-runtime`   | 运行时公共能力（S3 / 本地存储等）                                         |
| `packages/workflow-engine` | 工作流引擎（待开发）                                                      |
| `agent-provider-service/`  | 独立的示例 Agent 服务，零依赖 Node 22，不在 pnpm workspace 中，可单独部署 |
| `infra/`                   | `docker-compose.yml`（Postgres 16、Redis 7，可选 `provider` 服务）        |
| `specs/NN-*/`              | 01–32 分目录规格，每个目录包含 `requirements.md`、`design.md`、`task.md`  |

## 技术栈

- **Monorepo**：pnpm 10 workspace + Turborepo；Node ≥ 22；TypeScript 6；包名 `@agent-studio/*`。
- **后端**：NestJS 12、Prisma 7 + PostgreSQL 16、ioredis 6 + BullMQ 6、pino 日志、argon2 密码哈希、nodemailer。
- **前端**：React 19、React Router 7、Ant Design 6、TanStack Query 5、Zustand 5、react-hook-form + Zod。
- **校验**：所有跨端结构定义在 `packages/contracts`，使用 Zod 4。
- **测试**：Vitest 5（单元与集成）、Playwright（E2E）、示例服务使用 `node:test`。

## 常用命令

```bash
pnpm install
pnpm db:migrate && pnpm db:seed
pnpm dev              # web :5173，api :3000
pnpm typecheck && pnpm lint
pnpm test             # 全部单元与集成测试（串行）
pnpm test:e2e         # 构建 api/web 后运行 Playwright
pnpm test:provider    # 示例 Agent 服务测试
PROVIDER_TOKEN=... pnpm provider:contract <baseUrl>   # Provider 契约测试
```

## 本机环境

- macOS 26：PostgreSQL 使用 Postgres.app，Redis 从源码编译；brew 依赖无法安装。
- 本机没有 Docker，涉及 Docker 的验收需要在其他环境完成。
- 配置放在根目录 `.env`（已 gitignore），模板是 `.env.example`，仓库中不得出现真实密钥。

## 协作约定

- 使用中文。按 `specs/` 的编号与依赖顺序开发；Claude 负责开发与修复，Codex 负责 CR 与回归验收（最多 2 轮）。
- 测试通过后，在 `task.md` 和 `design.md` 中勾选并填写证据；未运行的测试不算通过。
- 不修改 `docs/`。只在用户要求时提交或推送代码。
