# 05 外部 Agent 协议契约与独立示例服务 — 任务

前置目录：[01-project-skeleton](../01-project-skeleton/task.md)（已完成）。

- [x] TASK-001 协议契约与 JSON Schema 导出
  - 关联：REQ-001；DES-001
  - 前置依赖：[01 TASK-003](../01-project-skeleton/task.md)
  - 验证：`agent-protocol.spec.ts`。
  - 结果：15 项通过。改动：`packages/contracts/src/agent-protocol.ts`（新增）、`src/index.ts`、`scripts/export-schemas.ts`（新增）、`schemas/agent-protocol/*.json`（9 个，生成）、`package.json`（`contracts:export-schemas`，devDependency `tsx`）、`tsconfig.json`；根 `.prettierignore` 排除生成的 Schema。
- [x] TASK-002 示例服务骨架、认证与健康检查
  - 关联：REQ-002；DES-002
  - 前置依赖：TASK-001
  - 验证：`agent-provider-service/test/auth.test.mjs`。
  - 结果：9 项通过。改动：`agent-provider-service/{package.json,package-lock.json}`、`src/{server,app,config,http,log,validate}.mjs`、`src/auth/bearer.mjs`（均新增）。
- [x] TASK-003 三种能力与 mock/live 模型适配
  - 关联：REQ-003；DES-003
  - 前置依赖：TASK-002
  - 验证：`agent-provider-service/test/capabilities.test.mjs`；live 模式人工真实调用记录。
  - 结果：9 项通过（mock 三种能力、legacy、输入校验、签名下载；live 适配器用本地模拟的 OpenAI 兼容服务验证请求、错误分类与密钥不泄露）。改动：`src/routes/*`、`src/model-adapters/*`、`src/artifacts/store.mjs`（均新增）。
  - **AT-04 未执行**：本机没有模型 Key（根 `.env` 未配置任何模型变量），文本与图片的真实调用未做。配置 `MODEL_MODE=live` 与 Key 后需人工各调用一次并补记录。
- [x] TASK-004 幂等与异步任务持久化
  - 关联：REQ-004；DES-004
  - 前置依赖：TASK-002（可与 TASK-003 并行，文件不重叠）
  - 验证：`agent-provider-service/test/idempotency.test.mjs`。
  - 结果：8 项通过（同键重放与并发、409 冲突、异步同一受理 ID、按 invocationId 查询、重启后查询与恢复执行、可重试失败重新执行、不可重试失败重放、过期清理）。改动：`src/jobs/{store,runner}.mjs`（新增）。
- [ ] TASK-005 Docker 与运行说明
  - 关联：REQ-005；DES-005
  - 前置依赖：TASK-003、TASK-004
  - 验证：镜像构建与容器健康检查记录。
  - 已完成：`agent-provider-service/{Dockerfile,.dockerignore,.gitignore,.env.example,README.md}`；`infra/docker-compose.yml` 新增 `provider` 服务（profile `provider`）。
  - **阻塞**：本机没有安装 Docker（`docker: command not found`），按记忆中的环境限制也无法用 brew 安装，因此 `docker build` 与容器健康检查未运行，本任务保持未完成。
  - 等价验证：在干净目录中按 Dockerfile 步骤执行（只复制 `package*.json` 与 `src/`，`npm ci --omit=dev`，用只含配置变量的环境以 `HOST=0.0.0.0` 启动），执行 Dockerfile 中的 HEALTHCHECK 命令退出码为 0，并且 `pnpm provider:contract` 11/11 通过（AT-03 的本地部分）。
  - 待办：在有 Docker 的环境执行 `docker build`、容器 `healthy` 检查、以非 root 用户写入持久卷，以及容器重建后查询已完成任务。
- [x] TASK-006 契约测试工具
  - 关联：REQ-006；DES-006
  - 前置依赖：TASK-001；对示例服务验证需 TASK-004
  - 验证：`provider-contract.spec.ts`。
  - 结果：6 项通过（对以子进程启动的示例服务全部通过；严格模式拒绝 http 产物地址；三类违规桩服务逐项报告失败原因；拒绝不安全的 baseUrl 且不发出请求；结果说明脱敏；超大响应与超期终态判为失败）。改动：`packages/contracts/src/provider-contract.ts`、`scripts/provider-contract.ts`（新增）；根 `package.json` 新增 `provider:contract`、`test:provider`。

## 验收记录（2026-12-20）

### 自动化测试

- `pnpm typecheck` 12/12、`pnpm lint` 12/12、Prettier 检查通过。
- `pnpm test` 全部通过：contracts 27（agent-protocol 15、provider-contract 6、pricing 6）、tools 136、api 125、database 61、web 24、worker 4、agent-runtime 11（另有 8 项 S3 跳过）。
- `pnpm test:provider`（示例服务 `node --test`）46 项通过：auth 9、capabilities 9、idempotency 8、review-r1 11、review-r2 9。
- `pnpm test:e2e` 15/15。
- 干净目录按 Dockerfile 步骤运行：HEALTHCHECK 退出码 0，`pnpm provider:contract` 11/11。

### Codex CR 与回归

- **首轮 CR**：10 项，9 项成立并修复，1 项部分接受：
  1. 同步可重试失败删除记录，同键换输入可重新执行 → 保留 FAILED 记录与摘要。
  2. 图片已生成后的失败会重复付费生成 → 生成后的失败一律不可重试。
  3. live 图片 URL 下载无主机与地址限制 → 默认只接受 b64_json；`IMAGE_DOWNLOAD_HOSTS` 白名单加安全下载（全部解析地址公网、连接固定、拒绝重定向）。
  4. 协议时限超时被当作不可重试的取消 → 按 `signal.reason` 区分。
  5. 契约工具的重放检查过弱 → 核对 invocationId 与稳定输出；异步重放只接受 202 受理结构。
  6. 契约工具默认经明文 http 发送凭据 → 默认拒绝 http，`--allow-http` 仅限本地开发地址，在任何请求前检查。
  7. 结果说明可能泄露回显的凭据 → 统一脱敏并截断。
  8. 附件与 Idempotency-Key 未按契约校验 → 逐项校验，请求头必需。
  9. 产物读取流错误可能使进程退出 → 先打开文件再写响应头，使用 pipeline。
  10. Compose 中 `PUBLIC_BASE_URL` 固定为 localhost → 改为可配置。部分接受：本项目的平台应用在宿主机运行，默认保持 localhost。
- **回归第 1 轮**：6 项，全部成立并修复：
  - 关停或崩溃时已付费的图片会被重新生成 → 新增 `paid` 列与 `onPaid` 回调。
  - 结果提交失败会允许重复付费 → 生成、落盘、提交分阶段处理。
  - 清理会删除执行中的任务，过期执行可覆盖新执行 → 只清理终态；结果写入核对 `attempt`。
  - 契约工具无上限缓冲响应 → 8 MiB 上限。
  - 超过轮询时限的终态被判为通过 → 每轮按剩余预算限制。
  - Compose 不能启用 live 模式 → 映射模型变量。
- **回归第 2 轮**（最后一轮）：3 项，全部成立并修复：
  - 已付费标记写入失败 → 同步重试后转入补写队列。
  - 结果提交与失败记录同时失败时任务挂起 → 待写队列每 2 秒补写，数据库恢复后无需重启即收敛；只有确认执行已过期才删除文件。
  - 损坏图片会被保存为成功 → 新增零依赖的 PNG / JPEG / WebP 结构校验。
- 回归已达 2 轮上限。第 2 轮的修复只由 Claude 本机测试（含故障注入用例）验证，没有第 3 轮 Codex 复核。

### 已知限制与取舍

- **TASK-005 阻塞**：本机没有 Docker，见 TASK-005。
- **AT-04 未执行**：没有模型 Key，live 模式的真实调用未做，见 TASK-003。
- **残余风险**：生成接口返回成功后，如果“已付费”标记在同步重试与补写期间一直写不进去，进程又恰好崩溃，重启后会重新生成一次。消除该风险需要供应商支持幂等键，PRD 不要求。
- 服务关停时正在获取的已生成图片记为不可重试失败（`MODEL_OUTPUT_UNAVAILABLE`），需要用新任务重新生成。
- `legacy-messages` 接口按 PRD §8.8 不提供幂等、异步与取消保证。

