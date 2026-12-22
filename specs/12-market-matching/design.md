# 12 Agent 市场与规则匹配 — 设计

## 技术背景

- Monorepo：pnpm 10 + Turborepo，包名 `@agent-studio/*`，Node ≥ 22、TypeScript 6（来源：`AGENTS.md`「技术栈」）。
- 后端 NestJS 12（ESM，导入带 `.js`）、Prisma 7 + `@prisma/adapter-pg` + PostgreSQL 16；前端 React 19 + React Router 7 + antd 6 + TanStack Query 5；跨端契约用 Zod 4，放在 `packages/contracts`（来源：`AGENTS.md`「技术栈」「目录结构」）。
- 包通过 `dist` 被 api、web 引用，改动后需先运行 `pnpm turbo build --filter='./packages/*'`（来源：`AGENTS.md`「目录结构」、[07 design](../07-agent-registry/design.md)）。
- 可复用模块：
  - 07 可执行判定 `registry.resolveExecutableVersion`（`packages/database/src/repositories/registry.ts`）；
  - 10 并发租约 `concurrencyLimit` / `leaseOccupancy`（`packages/service-governance/src/leases/leases.ts`）与健康状态 `agent_health_states`；
  - 11 价格版本 `agent_pricing`、平台费 `platformFeeOf` / `pricing.currentFeeRule`（`packages/contracts/src/service-pricing.ts`、`packages/database/src/repositories/pricing.ts`）；
  - 09 输入校验 `schemaIssues`（`packages/agent-gateway/src/schema.ts`，受限 Ajv + 正则超时）；
  - 02 登录回跳 `RequireAuth` → `/login?returnTo=`（`apps/web/src/features/auth/guards.tsx`）。

  （来源：现有代码）
- 本机没有 Docker；PostgreSQL 用 Postgres.app，Redis 从源码编译（来源：`AGENTS.md`「本机环境」）。
- 测试命令：`pnpm typecheck && pnpm lint`、`pnpm test`（串行）、`pnpm test:e2e`、`pnpm test:provider`（来源：`AGENTS.md`「常用命令」）。

## 分阶段交付

质量与统计数据来自尚未开发的目录，接入前按“样本不足”处理，接口字段已预留：

- 成功率、P50 耗时：[10 TASK-003](../10-service-governance/task.md) 指标；
- 评分与评价：[16](../16-acceptance-reviews/requirements.md)；
- 热门服务的“近 30 天验收通过次数”：[13](../13-job-dispatch/requirements.md) / 16。

在这之前：卡片与详情的评分、成功率显示“暂无可信评分”“样本不足”，P50 显示“暂无历史数据”；`recommended` 与 `rating` 排序按发布时间倒序；热门服务按发布时间补齐；匹配质量分用中性先验 0.5 并标注。

10 阶段 2（2026-12-21）已接入成功率与 P50：卡片与详情在样本 ≥ 5 时展示近 30 天成功率与成功调用的 P50（不足时仍显示样本不足），匹配评分的成功率分量使用同一数据（`agentQuality`，见 [10 DES-003](../10-service-governance/design.md)）。评分、`recommended` / `rating` 排序与热门口径已由 16 接入（2026-12-22，见 [16 DES-004](../16-acceptance-reviews/design.md)）。

`/jobs/new` 预选服务的检查待 13 实现发布页。E2E 当前验证到“登录后回到 `/jobs/new?agentId=`”。

## 与原设计的差异

1. **可执行判定单处定义**：
   - 07 的判定规则抽成 `judgeExecutable`，单个判定 `resolveExecutableVersion` 与新增的批量判定 `resolveExecutableVersions` 共用。
   - 批量版本用固定次数的查询，返回当前版本（含 Endpoint、能力、价格版本）、版本对应的健康状态与服务方公开资料。
   - 市场列表、详情、匹配都以它为准。SQL 只做粗筛。
2. **并发上限单处定义**：`limitOf(limits)` 从 10 的 `concurrencyLimit` 中抽出，批量占用 `leaseOccupancies` 同时返回最近一次取得租约的时间，供匹配 tie-break 使用。
3. **市场分页**：
   - 游标为 base64url JSON `{s, k, id}`，与排序方式绑定，校验后才拼入参数化 SQL。
   - SQL 预筛可执行的必要条件（开发者身份有效、凭据有效且有未销毁版本；热门另排除当前版本离线），最终仍以 07 判定为准（CR2）。
   - 按批补足一页，列表每次请求最多 5 批，热门最多 25 批。达到上限时返回已找到的条目与游标，可能是空页，前端显示“继续查找”（CR）。
   - 下一页从“最后检查过的行”之后开始，被排除的行不会重复检查。
   - 粗筛同时返回版本 ID，批量判定读到的当前版本不同（期间发布了新版本）时跳过该行（CR）。
   - 游标严格校验：时间键为 0001–9999 年的规范 UTC ISO 且能原样还原，价格为非负整数，否则返回 400（CR、CR2）。
4. **能力字典公开**：`GET /capabilities` 改为 `@Public`，供游客在市场按能力筛选；只含能力名称与说明。
5. **匹配候选池**：
   - 候选池为已发布、声明了任一所需能力的服务。
   - 他人的私有服务不进入候选池，不在过滤统计中暴露其存在；因此“未声明能力”不作为过滤原因统计。
   - 按 (发布时间, id) 键集分批扫描整个候选池（每批 200），每个能力维护全局前 5（CR）。
   - 单次最多扫描 5000 个服务；输入校验按 Schema 内容去重，累计耗时预算 1 秒。达到任一上限立即停止，返回 `complete: false`，13 不应把空候选当作“没有合适的服务”（CR、CR2）。
6. **输入字段顺序**：jsonb 不保留对象键的书写顺序，详情中的输入字段按“必填在前、再按名称”排序。
7. **401 不清除公开查询**（自测发现）：
   - 02 的会话失效处理会移除除会话外的全部查询。游客打开市场时 `/users/me` 返回 401，会移除正在请求的市场查询，页面停在加载中。
   - 公开查询（市场、能力字典）标记 `meta.public`，会话失效时保留；用户数据仍被清除。
   - 详情可能含所有者的私有服务：会话确认后才请求，会话查询失败时显示错误并可重试；`gcTime: 0`，离开页面即丢弃（CR、CR2）。

## 设计项

- [x] DES-001 市场查询与详情（关联 REQ-001、REQ-002、REQ-004.01）
  - 实现方案：
    - `MarketplaceService.list`：参数化 SQL 粗筛（已发布、公开、关键词 ILIKE 转义、能力 EXISTS、分类、标签不区分大小写、执行模式）与键集分页。按排序：newest / recommended / rating 用 `(published_at, id)` 降序；价格用 `(price_credits, id)`。
    - 过滤后按 `resolveExecutableVersions` 判定：可执行的展示；OFFLINE 展示但 `callable: false`；其余不展示。
    - `detail`：白名单 DTO（`market-view.ts`）只取冻结快照与价格版本，不含 executeUrl / healthUrl / credentialRef / 联系邮箱。私有非所有者、不可发现或 ID 格式错误一律 404。
    - `featured`：最多 8 个可调用服务。
  - 涉及文件：`packages/contracts/src/marketplace.ts`（新增）、`apps/api/src/marketplace/*`（新增）、`packages/database/src/repositories/registry.ts`、`apps/api/src/registry/registry.controller.ts`、`apps/api/src/app.module.ts`。
  - 接口与数据变化：`GET /api/v1/agents`、`GET /api/v1/agents/:id`、`GET /api/v1/market/featured`（公开）；`GET /capabilities` 改为公开。无迁移。
  - 验证方式：`apps/api/test/marketplace.int-spec.ts`、`packages/database/test/executable-version.int-spec.ts`（批量与单个一致）。
  - 完成证据：
    - `marketplace.int-spec.ts` 13 项通过：可见性（私有、暂停、禁用不出现，离线展示不可调用）、内部字段不泄露、筛选、价格排序与游标、补足一页、详情白名单与 404、热门，以及 CR 回归（异常游标、空页续查、热门被离线或失效服务遮挡、版本变化跳过、预筛一致）。
    - `executable-version.int-spec.ts` 5 项通过，其中批量与单个判定在 3 种查看者下逐个一致。
    - `pnpm test` 中 api 240 项、database 117 项全部通过（2026-12-20）。
- [x] DES-002 规则匹配（关联 REQ-003）
  - 实现方案：
    - `score.ts` 纯函数：`scoreOf` 计算四个分量与总分，样本不足用先验；`compareRanked` 稳定排序，依次比较总分、距上次分配时间（从未分配最先）、agentId；`reasonsOf` 生成推荐原因。
    - `MatchingService.match`：校验参数 → 候选池 SQL → 批量判定、批量占用、当前费率 → 逐个硬过滤，每个服务只计首个原因 → 按能力分组取前 5。
    - 并发已满标记 `queued`，不过滤。
  - 涉及文件：`apps/api/src/scheduler/matching/*`（新增）、`packages/service-governance/src/leases/leases.ts`。
  - 接口与数据变化：`MatchingModule` 导出 `MatchingService` 供 13 调用；无 HTTP 接口。
  - 验证方式：`apps/api/test/matching.spec.ts`、`apps/api/test/matching.int-spec.ts`。
  - 完成证据：
    - `matching.spec.ts` 8 项通过：权重和为 1、分量与总分、先验、稳定排序、推荐原因、校验去重与预算。
    - `matching.int-spec.ts` 7 项通过：超预算、离线、他人私有、Schema 不兼容、模式、数据声明均被过滤并统计；满载 queued；tie-break；两次一致；多能力；无候选；跨批扫描与全局前 5（AT-09）。
- [x] DES-003 首页与市场页面（关联 REQ-004）
  - 实现方案：
    - 首页热门区改为真实数据（`Featured`）；入口改为浏览市场、发布任务、成为开发者。
    - `/agents` 的筛选条件保存在地址栏，用游标“加载更多”；有 Loading / Empty / Error 状态；≤ 767 px 单列（antd `xs=24`）。
    - `/agents/:id` 显示数据声明提示、输入字段表、示例与服务信息。“使用此服务发布任务”链接到 `/jobs/new?agentId=`，由 `RequireAuth` 完成登录回跳；离线时按钮禁用。
    - 导航移除 `/agents`、`/agents/:id` 占位。
  - 涉及文件：`apps/web/src/pages/Home.tsx`、`apps/web/src/pages/market/{Market,AgentDetail}.tsx`（新增）、`apps/web/src/features/marketplace/{api.ts,AgentCard.tsx}`（新增）、`apps/web/src/{navigation.ts,router.tsx}`、`apps/web/src/features/auth/session.ts`、`apps/web/src/features/registry/api.ts`。
  - 接口与数据变化：无。
  - 验证方式：`apps/web/e2e/marketplace.spec.ts`（含 375 px 视口）、`apps/web/e2e/shell.spec.ts`、`apps/web/test/{navigation,market-session}.spec.ts`。
  - 完成证据：
    - `e2e/marketplace.spec.ts` 2 项通过：游客首页热门 → 搜索与筛选 → 详情 → 发布 → 登录 → 回到 `/jobs/new?agentId=`；404 提示与 375 px 单列。
    - `e2e/shell.spec.ts` 更新后通过；`pnpm test:e2e` 39 项全部通过。
    - web 单测 `navigation.spec.ts`、`market-session.spec.ts`（不修复时失败）、`market-page.spec.tsx`（空页续查、详情缓存隔离、会话失败重试）通过，web 共 41 项。

## 待确认项

1. 评分权重与先验为 PRD 初始建议；“等待时间”tie-break 定义为“距上次取得租约的时间”（假设）。
2. 热门统计口径（验收通过次数、30 天）为假设，接入 13/16 后实现。
3. 满载服务最长排队时间 5 分钟（`MATCH_QUEUE_MAX_WAIT_MS`）为假设，超时由 13 处理。
4. 数据范围顺序 `task-input-only` < `retain-logs-30d` < `retain-for-improvement`（`DATA_SCOPE_ORDER`）为假设：服务的声明不能超过用户允许的范围。
5. 标签筛选为“任一命中”（假设）。
