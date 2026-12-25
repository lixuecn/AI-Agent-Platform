# 01 工程骨架 — 设计

## 技术背景

> 项目根目录缺少 `AGENTS.md`，且尚无代码；以下技术背景均来自 PRD，标注“本设计约定”的条目是 PRD 未规定、本设计补充的内容，均列入待确认项。

- 语言与架构：全 TypeScript，模块化单体 API + 独立 Worker（来源：docs/AI-Agent-Marketplace-PRD.md §7.1）。
- 前端：React + TypeScript + Vite；UI 使用 Ant Design（PRD §7.1 二选一，已与用户确认）；状态 Zustand + TanStack Query；表单 React Hook Form + Zod（来源：PRD §7.1）。
- 后端：NestJS；数据库 PostgreSQL + Prisma；队列 Redis + BullMQ；文件 S3 兼容对象存储（来源：PRD §7.1）。
- 目录结构：`apps/{web,api,worker}`、`packages/{agent-runtime,workflow-engine,tools,contracts,database}`、`infra/docker-compose.yml`（来源：PRD §7.4）。
- 接口规范：统一前缀 `/api/v1`；错误含 code、message、requestId，不返回堆栈或密钥（来源：PRD §11、§11.1）。
- 可观测性：requestId/runId/nodeId 串联日志；日志脱敏（来源：PRD §12）。
- Redis 运维：持久化、noeviction（来源：PRD §12 安全需求-运维）。
- 测试命令：`pnpm test`（Vitest 单元 + 集成）、`pnpm test:e2e`（Playwright）（来源：本设计约定，AGENTS.md 缺失；实现见根 `package.json`）。
- 可复用模块：无，仓库当前只有 `docs/`。

## 设计项

- [x] DES-001 Monorepo 与构建（关联 REQ-001）
  - 实现方案：根目录 `package.json`（private，`packageManager: pnpm`）、`pnpm-workspace.yaml`、`turbo.json`（build 依赖 `^build`，dev 持久任务不缓存）、`tsconfig.base.json`（strict、`moduleResolution: bundler` 供 ESM 包，api 单独覆盖为 `node16`）。共享包用 tsup 输出 `dist/index.cjs` + `dist/index.js` + `.d.ts`，`exports` 声明 `import`/`require`/`types`。lint/格式化用 ESLint + Prettier（Nest 与 Vite 模板默认），根目录统一配置。
  - 涉及文件：`package.json`、`pnpm-workspace.yaml`、`turbo.json`、`tsconfig.base.json`、`.eslintrc.cjs`/`eslint.config.js`、`.prettierrc`、`.gitignore`、`.npmrc`、`packages/*/package.json`、`packages/*/tsup.config.ts`、`packages/*/src/index.ts`（均新增）。
  - 接口与数据变化：无。
  - 验证方式：`pnpm build && pnpm lint && pnpm typecheck`；api 目录 `require('@agent-studio/contracts')` 冒烟。
  - 完成证据：TASK-001、TASK-002 完成；`pnpm lint`/`pnpm typecheck` 10/10、构建与 CJS/ESM 加载冒烟通过。与设计的差异：TypeScript 锁定 `~6.0.3`（7.x 原生版无 JS API，tsup dts、typescript-eslint、Nest CLI 不可用）；NestJS 12 仅提供 ESM，api 改为 ESM（`module/moduleResolution: NodeNext`）而非编译为 CJS；ESLint 使用 `eslint.config.mjs`；`dev` 不再用 `--parallel`，以保留 `^build` 顺序。
- [x] DES-002 API 基础设施（关联 REQ-002）
  - 实现方案：
    - DES-002.01 `main.ts` 设置 `setGlobalPrefix('api/v1')`、`enableShutdownHooks()`、cookie-parser。
    - DES-002.02 `HealthModule`：`SELECT 1`（Prisma）与 Redis `PING`，各自 `Promise.race` 1 秒超时；任一失败返回 503。
    - DES-002.03 `AppException`（code、status、message、details）+ 全局 `AllExceptionsFilter`，将 Zod 错误、Prisma 唯一约束错误（P2002 → CONFLICT）、未知错误映射为统一结构；错误码常量放在 `@agent-studio/contracts` 的 `errors.ts`，前后端共享。
    - DES-002.04 `RequestIdMiddleware` 校验/生成 ID，挂到 `req.id`，经 AsyncLocalStorage 提供给日志。
    - DES-002.05 `nestjs-pino`，`redact.paths` 覆盖 headers.authorization、headers.cookie 及 `*.password`、`*.apiKey`、`*.token`、`*.secret`，`censor: '[REDACTED]'`。
    - DES-002.06 `ConfigModule` + Zod `envSchema`（放在 `apps/api/src/config/env.ts`），校验失败时只输出 issue path。
    - DES-002.07 `ZodValidationPipe` + `@ZodBody(schema)`/`@ZodQuery(schema)` 装饰器；schema 来自 contracts。
  - 涉及文件：`apps/api/src/main.ts`、`app.module.ts`、`config/env.ts`、`common/errors/app-exception.ts`、`common/errors/all-exceptions.filter.ts`、`common/request-id.middleware.ts`、`common/zod-validation.pipe.ts`、`common/logger.ts`、`health/health.module.ts`、`health/health.controller.ts`、`infra/prisma.service.ts`、`infra/redis.service.ts`；`packages/contracts/src/errors.ts`（均新增）。
  - 接口与数据变化：新增 `GET /api/v1/health`。
  - 验证方式：`apps/api/test/health.int-spec.ts`、`errors.int-spec.ts`、`request-id.int-spec.ts`；`logger.spec.ts`、`env.spec.ts` 单元测试。
  - 完成证据：TASK-004 完成；api 单元 15/15、集成 `health`/`errors` 通过。与设计的差异：requestId 未单独写 `RequestIdMiddleware`，改由 nestjs-pino 的 `genReqId`（`common/logger.ts` + `common/request-id.ts`）生成并回写响应头，异常过滤器在 ID 缺失时兜底（覆盖请求体解析失败）；未使用 `ConfigModule`，`AppModule.forRoot(env)` 注入 Zod 校验后的 env；`bootstrap.ts` 在 `app.init()` 后追加 JSON 404 兜底（前缀外路径）；Redis 服务启动时最多等待 2 秒连接就绪。
- [x] DES-003 Worker 基础设施（关联 REQ-003）
  - 实现方案：`apps/worker/src/main.ts` 创建 ioredis 连接（`maxRetriesPerRequest: null`，BullMQ 要求）与 Prisma；`bootstrap/retry.ts` 指数退避，总时长 30 秒；`shutdown.ts` 监听信号，依次 `worker.close()`（等待处理中任务）→ 断开 Redis/Prisma，超时强制退出（退出码 1）。冒烟处理器 `queues/system-smoke.ts` 把 `{echo}` 写入 Redis key `smoke:<id>`（TTL 60 秒）。API 侧 `DevModule` 仅在非生产环境注册（`POST /api/v1/dev/smoke`、`GET /api/v1/dev/smoke/:id`）。队列名常量放 `@agent-studio/contracts/queues.ts`。
  - 涉及文件：`apps/worker/src/{main.ts,bootstrap/retry.ts,shutdown.ts,queues/system-smoke.ts,config.ts}`、`apps/api/src/dev/dev.module.ts`、`apps/api/src/dev/dev.controller.ts`、`packages/contracts/src/queues.ts`（均新增）。
  - 接口与数据变化：新增开发接口（生产不注册）；新增队列 `system-smoke`。
  - 验证方式：`apps/api/test/smoke.int-spec.ts`（投递并轮询结果）；`apps/worker/test/shutdown.int-spec.ts`（子进程中发送 SIGTERM）。
  - 完成证据：TASK-005 完成；`smoke.int-spec.ts` 3/3、`shutdown.int-spec.ts`、`retry.spec.ts` 3/3 通过。与设计的差异：启动探测用一次性 Redis 客户端（`bootstrap/probe.ts`，ioredis 默认重试下 connect 不会失败），每次尝试受剩余启动时长约束；API 侧队列连接为快速失败的生产者连接（`maxRetriesPerRequest: null` 仅用于 Worker），未就绪或 2 秒未完成时返回 503。
- [x] DES-004 Web 外壳（关联 REQ-004）
  - 实现方案：Vite `react-ts` 模板；`ConfigProvider locale={zhCN}`；React Router `createBrowserRouter`，`AppLayout`（antd Layout + Menu）承载 PRD §6 路由，未实现页面使用 `ComingSoon`；`components/state/{Loading,Empty,ErrorState,Forbidden}.tsx`；`lib/api-client.ts` 基于 fetch，`credentials: 'include'`，自动带 `X-Request-Id`，非 2xx 抛 `ApiError{code,message,requestId,status}`；`QueryClientProvider` 默认对 4xx 不重试；`vite.config.ts` `server.proxy['/api'] = http://localhost:3000`；页脚 `HealthBadge` 用 `useQuery` 每 30 秒轮询。
  - 涉及文件：`apps/web/{index.html,vite.config.ts,src/main.tsx,src/router.tsx,src/layouts/AppLayout.tsx,src/pages/Home.tsx,src/pages/ComingSoon.tsx,src/components/state/*.tsx,src/components/HealthBadge.tsx,src/lib/api-client.ts,src/lib/query-client.ts}`（均新增）。
  - 接口与数据变化：无。
  - 验证方式：Vitest + Testing Library 单测（状态组件、api-client）；Playwright `e2e/shell.spec.ts`（导航、健康状态、Tab 焦点）。
  - 完成证据：TASK-007 完成；Vitest 9/9、`vite build` 通过；Playwright `e2e/shell.spec.ts` 4/4 通过。与设计的差异：导航 Menu 外包 `<nav aria-label="主导航">` 作为可访问性地标；Vite 代理目标从根 `.env` 读取（进程环境变量优先）。
- [x] DES-005 数据库包（关联 REQ-005）
  - 实现方案：`packages/database/prisma/schema.prisma`，本目录只建 `_meta` 占位模型以验证迁移链路（后续目录各自追加模型）；约定主键 `String @id @default(uuid()) @db.Uuid`、时间 `@db.Timestamptz(3)`、表名 snake_case（`@@map`）。导出 `createPrismaClient()` 与类型。脚本 `db:migrate`（`prisma migrate dev`）、`db:deploy`、`db:seed`（`prisma/seed.ts`，upsert 实现幂等）、`db:reset:test`。测试辅助 `test-utils/reset.ts` 用 `TRUNCATE ... RESTART IDENTITY CASCADE` 清空除 `_prisma_migrations` 外的表。Prisma 大版本在实施时锁定，生成目录与 driver adapter 要求以所选版本文档为准。
  - 涉及文件：`packages/database/{package.json,prisma/schema.prisma,prisma/seed.ts,src/index.ts,src/test-utils/reset.ts}`（均新增）。
  - 接口与数据变化：新增数据库 `agent_studio`、`agent_studio_test`。
  - 验证方式：集成测试 `packages/database/test/migrate.int-spec.ts`（迁移后表存在）、`seed.int-spec.ts`（执行两次计数不变）。
  - 完成证据：TASK-003 完成；迁移、种子、测试库保护测试 7/7 通过。Prisma 锁定 7.10.1：`prisma-client` 生成器（输出 `src/generated/prisma`，ESM）、`prisma.config.ts` 提供连接串、`@prisma/adapter-pg` 驱动适配器，tsup 开启 `shims`。与设计的差异：未建 `db:reset:test` 脚本，测试由 globalSetup 执行 `migrate deploy` 并在用例中调用 `resetDatabase`；测试库保护为库名以 `_test` 结尾且不等于 `DATABASE_URL`。
- [x] DES-006 对象存储（关联 REQ-006）
  - 实现方案：接口类型定义在 `packages/contracts`；实现放在 `packages/agent-runtime/src/storage/`，供 api（附件上传、产物下载）与 worker（产物写入）共同引用。PRD §7.4 未列存储包，因此不新增包，选用运行时包是因为产物写入是主要使用方。`LocalStorageDriver`（根目录 `STORAGE_LOCAL_DIR`，`path.resolve` 后校验仍在根目录内；相对路径由 `resolveLocalStorageDir` 按 pnpm 工作区根目录解析，见下方 2026-12-24 修复记录）；`S3StorageDriver`（@aws-sdk/client-s3，`forcePathStyle` 可配）。`assertSafeKey()` 拒绝 `..`、`/` 开头、`\\`。
  - 涉及文件：`packages/contracts/src/storage.ts`、`packages/agent-runtime/src/storage/{index.ts,local-driver.ts,s3-driver.ts,keys.ts}`（均新增）。
  - 接口与数据变化：环境变量 `STORAGE_DRIVER`、`STORAGE_LOCAL_DIR`、`S3_ENDPOINT`、`S3_BUCKET`、`S3_REGION`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`。
  - 验证方式：`packages/agent-runtime/test/storage.contract.spec.ts` 对两种驱动运行同一契约（s3 无配置时 `skip` 并输出原因）。
  - 完成证据：TASK-006 完成；local 契约与失败处理 11/11 通过。local 驱动先写临时文件再原子改名，只有 ENOENT/ENOTDIR 视为不存在，其他文件系统错误报 `STORAGE_UNAVAILABLE`。s3 契约 8 项因未配置 S3 跳过，未运行。
- [x] DES-007 本地环境（关联 REQ-007）
  - 实现方案：`infra/docker-compose.yml`（postgres:16、redis:7，redis 命令 `--appendonly yes --maxmemory-policy noeviction`）；本机通过 `brew install postgresql@16 redis` + `brew services start` 运行（与 compose 端口一致：5432/6379）；`.env.example` 列出 api/worker/web 变量；`scripts/dev-check.mjs` 启动前检查 5432/6379 可达，并给出中文提示。
  - 涉及文件：`infra/docker-compose.yml`、`.env.example`、`scripts/dev-check.mjs`（均新增）。
  - 接口与数据变化：无。
  - 验证方式：手动 + E2E：`pnpm dev` 后 Playwright 访问首页断言“服务正常”。
  - 完成证据：TASK-008.01、TASK-008.02 完成；`pnpm dev` 从无构建产物状态启动成功，健康检查 database/redis 均为 up，E2E 断言“服务正常”通过。与设计的差异：本机 brew 安装失败（Intel Mac + macOS 26，Command Line Tools 过旧），改用 Postgres.app + Redis 源码编译；compose 端口仅绑定 127.0.0.1，并用 `infra/postgres-init.sql` 创建测试库。
- [x] DES-008 测试设施（关联 REQ-008）
  - 实现方案：根 `vitest.workspace.ts`；api 集成测试文件后缀 `.int-spec.ts`，`globalSetup` 执行 `prisma migrate deploy` 到测试库；Playwright `webServer` 配置同时启动 api（`PORT=3100`，测试库）与 web（`vite preview` 代理到 3100）；`pnpm test` = 单元 + 集成，`pnpm test:e2e` = Playwright。
  - 涉及文件：`vitest.workspace.ts`、`apps/api/vitest.config.ts`、`apps/api/test/global-setup.ts`、`apps/web/vitest.config.ts`、`apps/web/playwright.config.ts`（均新增）。
  - 接口与数据变化：环境变量 `DATABASE_URL_TEST`。
  - 验证方式：`pnpm test`、`pnpm test:e2e` 均通过。
  - 完成证据：TASK-008.03 完成；`pnpm test` 11/11 任务通过，`pnpm test:e2e` 4/4 通过。与设计的差异：未建根 `vitest.workspace.ts`，各包独立配置由 turbo 调度，api 用 vitest projects 区分 unit/integration，database 包也有 globalSetup；共享的根 `.env` 读取工具为 `vitest.env.mjs`；新增 `REDIS_URL_TEST`（独立 Redis 库），避免测试与开发 Worker 共享队列。

## 待确认项

1. **PRD 之外的依赖**：Turborepo（任务编排与缓存）、tsup（共享包双格式输出，解决 Nest CJS 与 ESM 包互通问题）、Vitest/Playwright/Supertest（测试）、nestjs-pino（结构化日志与脱敏）、React Router（PRD 未指定路由库）、@aws-sdk/client-s3（S3 兼容存储）。
2. **存储实现位置**：PRD §7.4 没有存储包，本设计放在 `packages/agent-runtime/src/storage/`；如希望新增 `packages/storage`，需确认后调整。
3. **Prisma 版本**：已锁定 7.10.1（npm latest 为 8.0 预发布版），见 DES-005。
4. **AGENTS.md 缺失**：以 PRD 为技术背景；如后续补充 AGENTS.md，需核对差异。
