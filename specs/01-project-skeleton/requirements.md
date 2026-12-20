# 01 工程骨架 — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) §7.1、§7.3、§7.4（技术选型、运行一致性、Monorepo 工程结构）、§11.1（统一 API 前缀）、§12.4（可观测性）。

## 目标

搭建 PRD §7.4 所述 monorepo 工程骨架，让后续功能目录可以在统一的结构、规范和测试设施上开发；打通 Web → API → PostgreSQL/Redis → Worker 的最小链路。

## 用户

- 平台开发者（前端、后端、AI 工程师）。
- 测试与运维人员（本地启动、自动化测试）。

## 范围

- pnpm workspace + Turborepo monorepo：`apps/web`、`apps/api`、`apps/worker`、`packages/*`、`infra/`。
- API 基础设施：统一前缀、健康检查、统一错误响应、requestId、结构化日志与脱敏、配置校验。
- Worker 基础设施：Redis 连接、优雅退出、冒烟队列。
- Web 外壳：路由、布局、中文导航、通用页面状态组件、API 客户端。
- 数据库包：Prisma、迁移、测试库隔离、种子数据机制。
- 对象存储抽象：本地文件驱动 + S3 兼容驱动。
- 本地依赖服务与环境变量模板；lint、类型检查、单元/集成/E2E 测试命令。

## 非目标

- 任何业务功能（认证、Agent、任务等由后续目录负责）。
- 生产部署、镜像构建、CI/CD、监控告警（见 [19-deployment-delivery](../19-deployment-delivery/requirements.md)）。

## 需求

### REQ-001 Monorepo 工作区

- REQ-001.01 目录结构
  - 业务规则：骨架阶段建立 `apps/{web,api,worker}`、`packages/{agent-runtime,workflow-engine,tools,contracts,database}`、`infra/`；共享包名统一前缀 `@agent-studio/`。PRD §7.4 的 `packages/agent-gateway`、`packages/orchestration`（由 `workflow-engine` 改名）、`packages/service-governance` 分别由 [09](../09-agent-gateway/requirements.md)、[15](../15-workflow-orchestration/requirements.md)、[10](../10-service-governance/requirements.md) 建立；`agent-runtime`、`tools` 供平台托管能力（[28](../28-hosted-agents/requirements.md)、[04](../04-tool-registry/requirements.md)）使用。
  - 触发条件：开发者克隆仓库后执行 `pnpm install`。
  - 预期结果：所有 workspace 包被识别，应用通过 `workspace:*` 引用共享包。
  - 异常边界：锁文件与 `package.json` 不一致时 `pnpm install --frozen-lockfile` 失败。
  - 验收条件：`pnpm -r ls --depth -1` 列出上述 8 个包；`apps/api` 能 import `@agent-studio/contracts` 并通过类型检查。
- REQ-001.02 统一任务命令
  - 业务规则：根目录提供 `dev`、`build`、`lint`、`typecheck`、`test`、`test:e2e` 脚本，由 Turborepo 按依赖顺序执行。
  - 触发条件：在根目录执行脚本。
  - 预期结果：`pnpm build` 先构建共享包再构建应用；`pnpm dev` 同时启动 web、api、worker。
  - 异常边界：任一包构建失败时整体命令以非零码退出。
  - 验收条件：干净检出后 `pnpm build && pnpm lint && pnpm typecheck && pnpm test` 全部成功。
- REQ-001.03 共享包双格式输出
  - 业务规则：共享包同时输出 CommonJS 与 ESM，并在 `exports` 中声明，供 NestJS（CJS）与 Vite/Worker（ESM）使用。
  - 触发条件：应用引用共享包。
  - 预期结果：api 运行时 `require` 与 web 构建时 `import` 均可解析。
  - 异常边界：未构建共享包直接启动应用时，给出明确的“需先构建”报错而非静默失败。
  - 验收条件：`node -e "require('@agent-studio/contracts')"`（在 api 目录）与 web 生产构建均成功。

### REQ-002 API 基础设施

- REQ-002.01 统一前缀：所有业务路由挂在 `/api/v1` 下。验收：`GET /api/v1/health` 返回 200；`GET /health` 返回 404。
- REQ-002.02 健康检查
  - 业务规则：`GET /api/v1/health` 返回 `{status, checks:{database, redis}}`，无需登录，不暴露版本号以外的内部信息。
  - 预期结果：依赖全部可用时 HTTP 200、`status:"ok"`。
  - 异常边界：任一依赖不可用时 HTTP 503，对应 check 为 `"down"`，响应时间不超过 3 秒（单项检查超时 1 秒）。
  - 验收条件：集成测试分别在依赖正常、Redis 不可达时断言 200/503。
- REQ-002.03 统一错误响应
  - 业务规则：所有错误返回 `{code, message, requestId, details?}`；`code` 为机器可读大写常量；区分 `VALIDATION_FAILED`(400)、`UNAUTHENTICATED`(401)、`FORBIDDEN`(403)、`NOT_FOUND`(404)、`CONFLICT`(409)、`INSUFFICIENT_CREDITS`(402)、`RATE_LIMITED`(429)、`SERVICE_UNAVAILABLE`(503)、`INTERNAL_ERROR`(500)。
  - 异常边界：未捕获异常返回 `INTERNAL_ERROR`，响应体不含堆栈、SQL、密钥。
  - 验收条件：集成测试触发参数校验失败与未知异常，断言响应结构与不含 `stack` 字段。
- REQ-002.04 requestId
  - 业务规则：读取请求头 `X-Request-Id`（仅接受 1–64 位 `[A-Za-z0-9-_]`），否则生成 UUID；写入响应头与该请求所有日志。
  - 验收条件：请求携带合法 ID 时响应头原样返回；携带非法值时被替换为新 UUID。
- REQ-002.05 结构化日志与脱敏
  - 业务规则：JSON 日志，字段包含 `requestId`、`level`、`msg`；`authorization`、`cookie`、`password`、`apiKey`、`token`、`secret` 等字段输出为 `[REDACTED]`。
  - 验收条件：单元测试记录含上述字段的对象，断言输出已脱敏。
- REQ-002.06 配置校验
  - 业务规则：启动时用 Zod 校验环境变量（`DATABASE_URL`、`REDIS_URL`、`PORT`、`STORAGE_DRIVER` 等）。
  - 异常边界：缺失或格式错误时进程以非零码退出，日志列出变量名，但不打印变量值。
  - 验收条件：单元测试对缺失 `DATABASE_URL` 的配置断言抛出包含变量名的错误。
- REQ-002.07 全局输入校验：请求体、查询参数经 Zod schema 校验，非法时返回 `VALIDATION_FAILED` 及字段级 `details`。验收：集成测试提交非法字段，断言 400 与 `details[].path`。

### REQ-003 Worker 基础设施

- REQ-003.01 启动与连接：Worker 启动时连接 Redis 与数据库，失败时按指数退避重试，超过 30 秒仍失败则非零退出。验收：Redis 不可达时进程在 30 秒内退出并记录错误。
- REQ-003.02 优雅退出：收到 SIGTERM/SIGINT 时停止领取新任务，等待处理中任务完成（上限可配置，默认 30 秒）后退出。验收：集成测试在处理冒烟任务期间发送 SIGTERM，断言任务完成后进程退出码为 0。
- REQ-003.03 冒烟队列：提供 `system-smoke` 队列，仅在 `NODE_ENV !== production` 时由 API 的开发接口 `POST /api/v1/dev/smoke` 投递，Worker 消费后写回结果。验收：集成测试投递后 5 秒内查询到结果；生产模式下该接口返回 404。

### REQ-004 Web 外壳

- REQ-004.01 应用框架：React + TypeScript + Vite + Ant Design（中文语言包），TanStack Query、Zustand 已接入。验收：`pnpm --filter web build` 成功。
- REQ-004.02 路由与布局：按 PRD §6 预留路由与中文导航，未实现页面显示“建设中”；导航项随后续功能目录增减（PRD §6 的最终导航为工作台、Agent 市场、Jobs 大厅、工作流、开发者中心、积分账户、管理后台，由 [06](../06-developer-center/requirements.md) REQ-006 完成调整）。验收：E2E 依次点击导航，URL 与页面标题正确。
- REQ-004.03 页面状态组件：提供 Loading、Empty、Error（含重试与 requestId）、Forbidden 四种通用组件。验收：组件单元测试分别渲染并断言文案。
- REQ-004.04 API 客户端：统一前缀、携带 Cookie、解析统一错误为类型化异常；401 时跳转登录（跳转逻辑由 02 接入）。验收：单元测试模拟 400/500 响应断言错误对象含 `code`、`requestId`。
- REQ-004.05 系统状态：首页页脚显示 API 健康状态（正常/异常）。验收：E2E 在 API 正常时显示“服务正常”。
- REQ-004.06 可访问性基线：可见焦点样式；状态同时以文字和颜色表达。验收：E2E 用 Tab 键可聚焦导航项。

### REQ-005 数据库包

- REQ-005.01 Prisma 接入：`packages/database` 持有 schema、迁移与 PrismaClient 单例导出；所有主键为 UUID（不可预测 ID，PRD §10）。验收：`pnpm db:migrate` 在空库执行成功。
- REQ-005.02 测试库隔离：集成测试使用独立数据库（`*_test`），每个测试文件开始前清空业务表。验收：连续运行两次集成测试结果一致。
- REQ-005.03 种子机制：`pnpm db:seed` 幂等执行，重复执行不产生重复数据。验收：执行两次后记录数不变。

### REQ-006 对象存储抽象

- REQ-006.01 存储接口：`put(key, stream, meta)`、`get(key)`、`delete(key)`、`exists(key)`；驱动由 `STORAGE_DRIVER=local|s3` 选择。
- REQ-006.02 Key 规则：key 由服务端生成（`<类别>/<yyyy>/<mm>/<uuid>`），拒绝包含 `..`、绝对路径或反斜杠的 key。
- 异常边界：存储不可用时抛出可分类错误 `STORAGE_UNAVAILABLE`。
- 验收条件：local 驱动单元测试覆盖读写删与非法 key 拒绝；s3 驱动在配置 S3 环境变量时通过同一套契约测试（未配置时跳过并在报告中注明）。

### REQ-007 本地开发环境

- REQ-007.01 `infra/docker-compose.yml` 提供 PostgreSQL 16 与 Redis 7（`appendonly yes`、`maxmemory-policy noeviction`，PRD §12）。
- REQ-007.02 `.env.example` 列出全部变量及说明，不含真实密钥。
- REQ-007.03 本机未安装 Docker 时，可用 Homebrew 安装的 PostgreSQL/Redis 运行（已与用户确认）。
- 验收条件：按 `.env.example` 复制 `.env` 后，`pnpm dev` 启动三个应用，浏览器首页显示“服务正常”。

### REQ-008 测试设施

- REQ-008.01 单元测试：Vitest，覆盖 packages 与 web 组件。
- REQ-008.02 后端集成测试：API 使用 Supertest 连接真实 PostgreSQL/Redis。
- REQ-008.03 E2E：Playwright，测试前自动启动 api 与 web。
- 验收条件：`pnpm test` 与 `pnpm test:e2e` 均可在本机一条命令运行，至少各有一条通过的用例。

## 待确认项

1. 路由库：PRD 未指定，假设使用 React Router。
2. PRD 未列出的工程依赖（Turborepo、tsup、Vitest、Playwright、Supertest、pino）需确认，理由见 design.md。
3. 生产对象存储供应商未定；假设本地/测试用 local 驱动，生产用 S3 兼容服务。
4. `AGENTS.md` 缺失，技术背景以 PRD §7 为准（假设）。
