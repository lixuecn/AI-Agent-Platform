# 01 工程骨架 — 任务

- [x] TASK-001 初始化 monorepo 根配置
  - 关联：REQ-001.01、REQ-001.02；DES-001
  - 工作：创建根 `package.json`、`pnpm-workspace.yaml`、`turbo.json`、`tsconfig.base.json`、ESLint/Prettier 配置、`.gitignore`、`.npmrc`。
  - 涉及文件：见 DES-001
  - 前置依赖：无
  - 验证：`pnpm install` 成功；`pnpm turbo run build --dry-run` 列出任务图。
  - 完成记录（2026-12-19）：`package.json`、`pnpm-workspace.yaml`、`turbo.json`、`tsconfig.base.json`、`eslint.config.mjs`、`.prettierrc`、`.prettierignore`、`.gitignore`、`.npmrc`、`vitest.env.mjs`/`vitest.env.d.mts`。`pnpm install` 成功；dry-run 列出 contracts → agent-runtime/database → api/worker/web 的依赖图；`pnpm lint`、`pnpm typecheck` 10/10 通过。
- [x] TASK-002 创建共享包骨架
  - 关联：REQ-001.01、REQ-001.03；DES-001
  - 工作：创建 5 个 `packages/*`，配置 tsup 双格式输出与 `exports`；contracts 写入 `errors.ts`、`queues.ts`、`storage.ts`。
  - 前置依赖：TASK-001
  - 验证：`pnpm --filter "./packages/*" build`；CJS `require` 冒烟。
  - 完成记录：`packages/{contracts,agent-runtime,database,tools,workflow-engine}`，tsup ESM + CJS + d.ts（watch 模式不清空 dist）。构建通过；`require('@agent-studio/contracts')`、`require('@agent-studio/database')`、agent-runtime 的 `require`/`import` 均加载成功。
- [x] TASK-003 数据库包与迁移链路
  - 关联：REQ-005；DES-005
  - 工作：Prisma schema（`_meta` 占位模型）、client 导出、migrate/seed/reset 脚本、测试库清理工具。
  - 前置依赖：TASK-002；本机 PostgreSQL 已运行（TASK-008.01）
  - 验证：`migrate.int-spec.ts`、`seed.int-spec.ts`。
  - 完成记录：`packages/database/{prisma/schema.prisma,prisma.config.ts,prisma/migrations/20261219000000_init,prisma/seed.ts,src/client.ts,src/test-utils/{reset,migrate}.ts}`。`pnpm db:deploy`、`pnpm db:seed` 对开发库成功；database 测试 7/7 通过（迁移、种子幂等、测试库名保护：必须以 `_test` 结尾且不能等于开发库）。
- [x] TASK-004 API 基础设施
  - 关联：REQ-002；DES-002
  - 子任务：
    - [x] TASK-004.01 Nest 应用、前缀、配置校验（DES-002.01、DES-002.06）
    - [x] TASK-004.02 requestId 中间件与 pino 日志脱敏（DES-002.04、DES-002.05）
    - [x] TASK-004.03 统一异常过滤器与 Zod 校验管道（DES-002.03、DES-002.07）
    - [x] TASK-004.04 Prisma/Redis 服务与健康检查（DES-002.02）
  - 前置依赖：TASK-002、TASK-003
  - 验证：`health`、`errors`、`request-id` 集成测试；`logger`、`env` 单元测试。
  - 完成记录：`apps/api/src/{main,bootstrap,app.module}.ts`、`config/env.ts`、`common/{request-id,logger,zod-validation.pipe}.ts`、`common/errors/*`、`infra/*`、`health/*`。单元测试 15/15（env、request-id、logger、exceptions）；集成测试 `health.int-spec.ts`（200；Redis 不可达 3 秒内 503；前缀外 JSON 404）、`errors.int-spec.ts`（校验错误、合法/非法 X-Request-Id、坏 JSON 也带 requestId）通过。request-id 用例合并在 `errors.int-spec.ts` 中。
- [x] TASK-005 Worker 基础设施与冒烟队列
  - 关联：REQ-003；DES-003
  - 工作：Worker 启动重试、优雅退出、`system-smoke` 处理器；API `DevModule`。
  - 前置依赖：TASK-004
  - 验证：`smoke.int-spec.ts`、`shutdown.int-spec.ts`；生产模式下 dev 接口返回 404。
  - 完成记录：`apps/worker/src/{main,config,shutdown}.ts`、`bootstrap/{retry,probe}.ts`、`queues/system-smoke.ts`；`apps/api/src/dev/*`。`smoke.int-spec.ts` 3/3（5 秒内处理完成；Redis 不可用 3 秒内 503；生产模式 404）；`shutdown.int-spec.ts` 通过（确认任务处理中再 SIGTERM，任务完成后退出码 0）；`retry.spec.ts` 3/3（含卡住的探测受剩余时间约束）。依赖不可达时 `WORKER_STARTUP_TIMEOUT_MS=3000` 约 4 秒退出码 1（手动验证）。
- [x] TASK-006 对象存储驱动
  - 关联：REQ-006；DES-006
  - 工作：local/s3 驱动、key 校验、契约测试。
  - 前置依赖：TASK-002
  - 验证：`storage.contract.spec.ts`。
  - 完成记录：`packages/contracts/src/storage.ts`、`packages/agent-runtime/src/storage/*`。local 契约与失败处理 11/11 通过（写入失败保留原对象且不留临时文件；权限错误报 STORAGE_UNAVAILABLE）；s3 契约 8 项因未配置 S3 跳过，**未运行**，接入 S3 后需补跑。
- [x] TASK-007 Web 外壳
  - 关联：REQ-004；DES-004
  - 工作：Vite + antd + Router + Query；布局与中文导航；状态组件；api-client；HealthBadge。
  - 前置依赖：TASK-002（可与 TASK-004 并行）
  - 验证：Vitest 组件/客户端单测；`pnpm --filter web build`。
  - 完成记录：`apps/web/{index.html,vite.config.ts,src/**}`。Vitest 9/9（状态组件、api-client）；`tsc --noEmit && vite build` 通过（单包 729 KB 的体积告警，留待后续路由拆包）。
- [x] TASK-008 本地环境与测试设施
  - 关联：REQ-007、REQ-008；DES-007、DES-008
  - 子任务：
    - [x] TASK-008.01 brew 安装并启动 PostgreSQL 16、Redis 7；创建 `agent_studio`、`agent_studio_test` 库
      - 实际做法：brew 在本机（Intel Mac、macOS 26，Command Line Tools 过旧）安装失败，改用 Postgres.app（PostgreSQL 16.16）+ Redis 7.4.9 源码编译，以 `--appendonly yes --maxmemory-policy noeviction` 运行；两个库已创建。
    - [x] TASK-008.02 `infra/docker-compose.yml`、`.env.example`、`scripts/dev-check.mjs`
    - [x] TASK-008.03 Vitest workspace、API 集成测试 globalSetup、Playwright 配置与 `e2e/shell.spec.ts`
      - 实际做法：未建根 `vitest.workspace.ts`，各包独立 vitest 配置由 turbo 统一调度（api 用 projects 区分 unit/integration）。
  - 前置依赖：TASK-008.01 无依赖，应最先执行；TASK-008.03 依赖 TASK-004、TASK-007
  - 验证：`pnpm test`、`pnpm test:e2e` 全部通过。
  - 完成记录：`pnpm test` 11/11 任务通过（database 7、agent-runtime 11 + 8 跳过、web 9、worker 4、api 25）；`pnpm test:e2e` 4/4 通过（首页“服务正常”、导航与标题、404、Tab 焦点）；`scripts/dev-check.mjs` 依赖缺失时退出码 1、就绪时通过；删除全部 dist 与 Prisma 生成目录后 `pnpm dev` 可正常启动，健康检查 database/redis 均为 up。测试使用独立 Redis 库（`REDIS_URL_TEST`，db 15），与运行中的开发 Worker 隔离。

## Codex CR 处理记录（2026-12-19）

11 条意见经核实全部成立并已修复：测试库名保护收紧；`pnpm dev` 保留依赖构建顺序并先生成 Prisma 客户端；Worker 启动探测受总时长约束；compose 端口仅绑定 127.0.0.1；API 队列投递 Redis 不可用时快速 503；坏 JSON 请求补 requestId；本地存储原子写入与错误分类；Vite 代理读取根 `.env`；database 测试前生成 Prisma 客户端；测试 Redis 隔离且关闭测试等待任务确认开始处理。无不修复项。

## 本地联调发现的修复（2026-12-24）

- [x] **本地存储相对路径按工作区根目录解析**：`pnpm dev` 让 api、worker 各自以包目录为 cwd 启动，`.env.example` 的 `STORAGE_LOCAL_DIR=./storage-data` 被解析成两个目录。Worker 把产物写到 `apps/worker/storage-data`，API 去 `apps/api/storage-data` 读，下载返回 410 ARTIFACT_GONE；用户附件同理。E2E 配的 `../../.local/e2e-storage` 从两个包目录往上两级恰好相同，所以测试没有暴露。
  - 修复：新增 `packages/agent-runtime/src/storage/local-dir.ts` 的 `resolveLocalStorageDir`：绝对路径原样使用；相对路径按最近的 `pnpm-workspace.yaml` 所在目录解析；找不到工作区（部署镜像）时按 cwd 解析，生产用的是绝对路径 `/data`，不受影响。`createStorageDriver` 统一调用它。Playwright 的存储目录改为绝对路径；`.env.example` 补充说明。
  - 证据：`packages/agent-runtime/test/local-dir.spec.ts` 4 例（api/worker 两个启动目录解析到同一目录、绝对路径不变、无工作区时按 cwd、Worker 写入的文件落在工作区根目录且 API 能读到），agent-runtime 17 通过 + 8 跳过；反向验证：`createStorageDriver` 恢复直接使用原始路径后第 4 例失败。本地 `pnpm dev` 实测：`.env` 保持相对路径，新的异步图片任务产物写入仓库根目录 `storage-data`，各包目录不再生成存储目录，下载 200（image/png，4669 字节）。`pnpm typecheck` 17/17、`pnpm lint` 17/17、worker 143/143 通过。
- [x] **错误响应禁止缓存**：修复上一条后，修复前打开过的旧图片在 Chrome 里仍然显示失败，强制刷新也无效。原因是统一错误响应没有缓存头，而 Chrome 会把不带缓存头的 410 当作永久有效缓存，之后不再向服务端请求。用独立实验复现：服务端已恢复返回 200，刷新后图片请求仍只发出过 1 次（就是那次 410），图片宽度为 0。
  - 修复：`AllExceptionsFilter` 和前缀外的兜底 404 一律设置 `Cache-Control: no-store`；成功的下载响应原本就是 `private, no-store`。
  - 证据：`errors.int-spec.ts` 新增 4 例（400、401、前缀内未知路径 404、前缀外兜底 404 都带 no-store）；`delivery.int-spec.ts` 中产物下载与 agent-content 的“对象缺失 410”断言 no-store；两文件 28/28 通过。反向验证：删掉这两处 setHeader 后 6 例失败。运行中的本地 API 实测：404、401 响应都带 `Cache-Control: no-store`。
  - 已被浏览器缓存的旧 410 不会因服务端修复而失效，需要用户清除浏览器缓存（只影响本地联调时修复前打开过的页面）。
  - 补充（2026-12-25）：当时漏跑单元测试 `apps/api/test/exceptions.spec.ts`，其模拟响应对象没有 `setHeader`，5 例失败；全量测试时发现，已给模拟对象补 `setHeader`/`headersSent` 并断言每个错误响应都设置 no-store，5/5 通过。
