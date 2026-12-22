# 17 工作台 Dashboard — 设计

## 技术背景

- 后端 NestJS 12（ESM）、Prisma 7 + PostgreSQL 16、BullMQ 6；前端 React 19 + React Router 7 + antd 6 + TanStack Query 5；跨端契约用 Zod 4，放在 `packages/contracts`（来源：`AGENTS.md`「技术栈」）。
- 数据来源（口径只在定义方写一次，这里复用）：
  - 任务状态：13 `jobs` / `runs`；
  - 产物：14 `artifacts`（已入库 = `scan_status = CLEAN`）；
  - 积分：03 `credit_accounts` / `credit_ledger`（结算 = SETTLE 流水，`delta_held` 为负的消费额）；
  - 调用指标：10 `service-governance` 的 `DERIVED` / `AGG` SQL 片段与 `successRateOf`（成功 ÷（成功 + 失败 + 超时），样本 ≥ 5 才可信）；
  - 健康：10 `agent_health_states`；
  - 奖励：11 `developer_reward_accounts` / `developer_reward_ledger`；
  - 积分一致性告警：16 `reconcile_alerts`（结算与奖励对账差异）；
  - 队列：BullMQ `getJobCounts` 与最老等待任务。
- 角色：02/06 多角色（`user.roles` 每次请求从库读取）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。

## 设计项

- [x] DES-001 统计接口（关联 REQ-001、REQ-002、REQ-003）
  - 实现方案：
    - `GET /api/v1/dashboard/stats?view=consumer|developer|admin&from&to`；登录即可访问，视图权限由服务按 `DASHBOARD_VIEW_ROLES` 判定：developer 需 DEVELOPER，admin 需 ADMIN 或 OPERATOR（REVIEWER 不能看平台运行数据），否则 403。
    - 范围：缺省为截至现在的近 30 天；只给一端时另一端按 30 天补齐；开始晚于结束、超过 366 天 400。响应带实际统计范围 `range`。
    - 消费者：范围内创建的任务按状态计数，另加“等待外部结果”= 执行中且当前 Run 为 WAITING_EXTERNAL（执行中的子集，任务列表用 `status=RUNNING&runStatus=WAITING_EXTERNAL` 核对）；待验收取当前全部（待办，不受范围限制）；积分可用、冻结与范围内 SETTLE 流水消费；最近 5 个已入库成果（含任务标题）。
    - 开发者：自有 Agent 按状态计数；已发布服务的健康分布（无健康记录按 UNKNOWN）；范围内调用 `developerMetricsSummary`（10 新增，口径同 `metricsSummary`，按 Agent 开发者归属；耗时中位数只在成功率可信时给出）；奖励余额与范围内 GRANT 合计。
    - 管理员：各业务队列（除冒烟队列）的等待数、延迟数、最老等待时间（Redis 未就绪或 2 秒超时返回 null，其余数字照常）；活动 Run（未结束且平台仍在推进，不含结果待核对）；已发布服务 HEALTHY 占比；范围内调用的确定失败（含超时）与结果不明 `platformOutcomeCounts`（10 新增）；范围内新增的对账告警数。
  - 涉及文件：
    - 新增 `packages/contracts/src/dashboard.ts`、`apps/api/src/dashboard/{dashboard.module,dashboard.controller,dashboard.service}.ts`；
    - 修改 `packages/service-governance/src/metrics/metrics.ts`（`developerMetricsSummary`、`platformOutcomeCounts`）、`apps/api/src/app.module.ts`；
    - 可追溯（跨目录）：13 任务列表增加 `runStatus` 筛选与 `total`（`jobs-query.service.ts`、contracts `jobListQuerySchema` / `JobListView`），10 调用记录增加 `total`（`invocations-query.service.ts`、contracts `DeveloperInvocationListView`）。总数与列表同一筛选条件、不含游标。
  - 接口与数据变化：`GET /dashboard/stats`；`GET /jobs` 新增 `runStatus` 参数与 `total` 字段；`GET /developer/invocations` 新增 `total` 字段。无迁移。
  - 验证方式：`apps/api/test/dashboard.int-spec.ts`。
  - 完成证据：`dashboard.int-spec.ts` 8/8 通过（2026-12-22）——每个数字的断言、用户 A 不含 B、非开发者 403、普通用户与审核员 403、构造结果不明后数字增加、卡片与 `GET /jobs`（失败、等待外部结果、排队、待验收）和 `GET /developer/invocations` 的 `total` 一致、奖励发放与奖励流水合计一致、样本不足暂无数据、参数 400 与缺省 30 天。CR 7 轮后（第 7 轮通过）最终证据：`dashboard.int-spec.ts` 9/9（含队列先进先出、201 个优先级任务、真实延迟转入、失败立即重试、失锁恢复）、`dashboard-wait.spec.ts` 6/6；`pnpm test` 18/18（api 341）、`pnpm typecheck` / `pnpm lint` 17/17（2026-12-22）。
- [x] DES-002 工作台页面（关联 REQ-004）
  - 实现方案：
    - `/dashboard`：按角色显示可用视图 Tab（多角色可切换，默认开发者 > 管理员 > 消费者），视图与日期范围同步网址（`view`、`from` / `to` 为本地日期 `YYYY-MM-DD`，请求换算为当天起止）；切换范围保留上一份数据（半透明）直到新数据到达。
    - 卡片跳转（同样条件）：任务分组 → `/jobs?status=…&from&to`（等待外部结果另带 `runStatus`）；待验收 → `/jobs?status=REVIEWING`；结算消费 → `/account/credits?type=SETTLE&from&to`；调用与成功率 → `/developer/invocations?from&to`；奖励发放 → `/developer/rewards?from&to`。
    - 明细页的筛选同步网址并显示总数：任务列表（状态、执行状态、创建日期，`共 N 个`）、调用记录（日期，`共 N 条`）、奖励流水与积分流水（日期、流水类型）。日期换算统一用 `lib/day-range.ts`，同样的日期得到同样的范围。
    - 零样本：成功率（样本不足）、耗时中位数、可用率（无已发布服务）、最近成果、服务与健康分布显示“暂无数据”；范围内没有任务时提示“所选范围暂无数据”。成功率、待验收、结算消费、等待外部结果等卡片带口径说明。
    - 管理员卡片暂不跳转：告警与运行明细页面在 18（见跨目录影响）。
  - 涉及文件：新增 `apps/web/src/pages/dashboard/Dashboard.tsx`、`apps/web/src/features/dashboard/api.ts`、`apps/web/src/lib/day-range.ts`；修改 `router.tsx`、`navigation.ts`（工作台不再是占位页）、`pages/jobs/JobList.tsx`、`pages/developer/{Invocations,Rewards}.tsx`、`pages/Credits.tsx`、`features/jobs/api.ts`、`features/registry/api.ts`。
  - 接口与数据变化：无。
  - 验证方式：`apps/web/e2e/dashboard.spec.ts`。
  - 完成证据：`dashboard.spec.ts` 1/1 通过（2026-12-22）——两个真实失败任务（桩服务返回 422 不可重试失败）+ 一个待验收；点击“失败”卡片进入列表，`共 2 个` 与 2 行；切换为近 3 天后卡片变为 1、列表 `共 1 个`。`shell.spec.ts` 改为断言工作台已实现。CR 7 轮后（第 7 轮通过）最终证据：`pnpm test:e2e` 50/50；前端 `dashboard-page.spec.tsx`（S1、G1）、`session-cache.spec.tsx` 10 例（换号缓存隔离、持续挂载、聚焦重验、会话请求乱序、后台校验失败保留表单、页头换号）；web 76/76（2026-12-22）。

## 跨目录影响

- 13：任务列表增加 `runStatus` 筛选与 `total`；页面筛选同步网址。只增字段，原有调用不受影响。
- 10：调用记录增加 `total`，页面日期筛选同步网址；`service-governance` 新增两个汇总函数，复用原 SQL 口径。`developer-invocations.int-spec.ts` 的整体相等断言补上 `total: 0`。
- 11 / 03：奖励流水与积分流水的筛选同步网址（行为不变）。
- 14：E2E 桩服务 `stub-agent.ts` 增加 `fail` 应答（按协议 422 返回不可重试失败），用于构造失败任务。
- 18：管理员卡片（失败与结果不明、对账告警、队列）的明细页面由 18 提供；18 实现时补上从工作台的跳转，并按本目录的口径（范围内调用的失败与结果不明、范围内新增告警）核对条数。

## 决策与偏差

1. “等待外部结果”不是任务状态：按“执行中且当前 Run 为 WAITING_EXTERNAL”计数，作为执行中的子集显示，任务列表增加 `runStatus` 筛选以便核对。
2. 待验收数是待办，不受日期范围限制；其余任务数按创建时间归属范围（待确认项 1）。
3. 失败与未知结果按 10 的调用口径（已外发调用、按调用创建时间），失败含超时；与开发者视图、服务监控一致。
4. 管理员视图对 ADMIN 与 OPERATOR 开放，REVIEWER 不开放（PRD FR-16“管理员/运维”）。
5. 最近成果不受日期范围限制（“最近”），只取已入库产物。
6. 零样本：计数类显示 0（真实值），比例与中位数、列表显示“暂无数据”。

## CR 记录

### 第 1 轮（Codex，不通过：1 严重、4 一般、3 建议；全部核实属实，均已修复）

| 编号 | 问题 | 修复 | 回归证据 |
|---|---|---|---|
| S1 | 工作台查询键不含用户，同一 QueryClient 换账号（如重置密码后）可能先显示上一个用户的数据 | 查询键加用户 ID、未登录不请求；占位数据只沿用同一用户同一视图 | `apps/web/test/dashboard-page.spec.tsx` S1（去掉用户 ID 时该例失败） |
| G1 | 切换日期时保留旧数字，链接却已是新范围，此时点击条数不一致 | 占位数据期间卡片不可跳转（`aria-busy`），新数据到达后链接带新范围 | `dashboard-page.spec.tsx` G1（去掉禁用时该例失败） |
| G2 | 最老等待取 BullMQ 状态合并结果的第一个、用创建时间；页面无等待时长 | 普通等待取队首、优先级等待扫描前 200 个，按开始等待时刻（创建 + 延迟，与最近一次开始处理取较晚者）取最早；新增 `oldestWaitMs`，页面显示等待时长 | `dashboard-wait.spec.ts` 4 例；`dashboard.int-spec.ts` 普通/优先级先后两种顺序与延迟任务 |
| G3 | 汇总用调用上的 `agent_id`、明细用版本关联判断归属 | 汇总改为 版本 → Agent → 开发者，与调用记录一致 | 开发者用例：冗余 `agent_id` 指向他人、版本属本人的调用计入本人，列表总数一致 |
| G4 | 部分测试缺少对照数据 | 普通执行中对照（`runStatus` 筛选可区分）、范围外结算为 0、零样本完整对象断言、范围两端包含与相差 1 毫秒不包含、队列最老时间精确断言 | `dashboard.int-spec.ts` 9 例；去掉 `runStatus` 筛选或结算日期条件时用例失败 |
| A1 | 结算消费与积分账户公式不同 | 统一为 −Σ SETTLE.delta_held | 消费者用例 |
| A2 | 全平台失败统计带不需要的分位数 | `platformOutcomeCounts` 只做分类计数 | 管理员用例 |
| A3 | 奖励页没有范围内发放合计，无法核对卡片 | 奖励接口按日期筛选时返回 `grantedInRange`，页面显示“所选范围发放” | 开发者用例断言与卡片一致 |

第 1 轮修复后验证（2026-12-22）：`pnpm typecheck` 17/17、`pnpm lint` 17/17；`pnpm test` 全部通过（api 339、web 66 等）；`pnpm test:e2e` 50 通过。

### 第 2 轮（Codex，不通过：S1、G1、G4、A1–A3 通过；剩余 1 严重、3 一般、1 建议，全部核实属实，均已修复）

| 编号 | 问题 | 修复 | 回归证据 |
|---|---|---|---|
| S2 | 任务列表查询键不含用户；重置密码只清登录状态，同一 QueryClient 换账号后经工作台跳转可读到上一个用户的任务缓存 | 在身份变化处统一处理：`setSessionUser` 在登录用户 ID 变化（登录、注册、重置密码置空）时清除全部非公开缓存（与 401 处理共用 `clearPrivateQueries`），覆盖任务列表、详情、Run 等所有未按用户分键的查询；重置密码改用该函数 | `apps/web/test/session-cache.spec.tsx` 2 例（A 列表缓存 → 重置密码 → B 登录、B 请求挂起期间不显示 A 的任务；同一用户刷新不清、公开数据保留）；去掉清除时两例均失败 |
| G2-1 | 延迟任务转入等待时 BullMQ 把 `delay` 清零，重试任务的 `processedOn` 不是重新等待时刻，等待时长被高估 | 开始等待时刻改为任务实际进入等待的时刻：从未处理且非延迟入队的取创建时间；其余从最近一次开始处理（或创建）起在队列事件流中找该任务的 `waiting` 事件（新增、延迟到期、重试都会写）；事件流已裁剪时退回（重试取最近一次开始处理、延迟取到期时刻） | `dashboard-wait.spec.ts` 5 例；`dashboard.int-spec.ts` 真实 延迟 → 等待（10 分钟前创建、`promote` 后 `delay`=0，等待时长 ≥250ms 且 <10s）与真实失败立即重试（起点 ≥ 失败时刻、晚于上次开始处理）；改回旧公式时用例失败 |
| G2-2 | 优先级等待只扫前 200 个，最早进入的低优先级任务可能被漏掉 | 优先级分数 = 优先级 × 2³² + 入队计数：Lua 逐个优先级取队首，按入队计数取最早进入者，不受集合大小影响；普通等待队首即最早进入（同一端推入） | 集成用例：最早的优先级 10 + 其后 200 个优先级 1，选中最早者；3 个普通任务先进先出；改为按分数取首个时用例失败 |
| G3-1 | 调用明细的 Agent 筛选、返回的 `agentId` 仍用冗余列，与版本归属不一致 | 筛选改为 `agentVersion.agentId`，返回的 `agentId` 取版本所属 Agent（监控链接随之正确） | 开发者用例：异常记录按本人 Agent 筛选可见且 `agentId` 为本人 Agent，按他人 Agent 筛选总数 0；改回冗余列时用例失败 |
| A4 | 奖励页切换日期时“所选范围发放”短暂显示旧范围合计或 0 | 占位数据期间或合计为空时该卡片显示加载 | 类型检查与全量前端测试（未单独加用例） |

第 2 轮修复后验证（2026-12-22）：`pnpm typecheck` 17/17、`pnpm lint` 17/17；`pnpm test` 18/18 全部通过（api 340、web 68、worker 115 等；首次全量时 `acceptance-panel.spec.tsx` 一例负载下超时，单独运行 16/16 通过，重跑全量通过）；`pnpm test:e2e` 50 通过。

### 第 3 轮（Codex，用户授权；不通过：G3-1、A4 通过，第 1 轮各项无退化；剩余 1 严重、2 一般、3 建议，全部核实属实，均已修复）

| 编号 | 问题 | 修复 | 回归证据 |
|---|---|---|---|
| S3 | 会话重新获取（聚焦/失效重取）直接成功返回另一账号（其他标签页换号），不经过 401 与 `setSessionUser`，任务缓存未清 | 新增 `installSessionIdentityWatcher`（`main.tsx` 安装）：监听会话查询数据变化，用户 ID 与上次确认的不同即 `clearPrivateQueries`；首次确认会话与同一用户刷新不清 | `session-cache.spec.tsx` 新增 2 例（`/users/me` 刷新为 B → 任务缓存清空、B 请求挂起期间不显示 A；首次确认/同用户不清）；去掉清除时两例失败 |
| G2-3 | 从 `processedOn` 起取第一条 waiting：首次入队与开始处理同毫秒时误取首次入队 | 从 `processedOn − 5s`（时钟偏差余量）起顺序扫描，该任务的 active 作废之前的 waiting，取最后一条有效 waiting；处理过的任务扫过 `processedOn + 5s` 或流结束才确定 | `dashboard-wait.spec.ts` G2-3 序列（`1000-0 waiting / 1000-1 active / 91000-0 waiting` → 91000）与跨页/作废用例；去掉 active 作废时跨页用例失败（G2-3 序列需同时去掉作废与“取最后一条”才失败，两者互为保护） |
| G2-4 | 失锁恢复用 RPUSH 插到消费端，队首不再是最老任务 | `fifoCandidates`：从消费端起取到第一个从未处理的任务为止（从未处理的只能是 LPUSH 进入，RPUSH 任务都在其消费端一侧），各自按实际进入等待时刻比较；上限 50 个 | 集成用例：A 等待中、B 执行中失联（删锁键 + 两次失锁检查）→ B 在消费端，最老仍为 A；只看队首时用例失败 |
| A5 | 优先级种类上限 256、计数回绕、限流退回计数为 0 | 不再按入队计数比较：每个优先级取计数为 0 的（退回，≤50）与计数大于 0 的第一个，各自按实际进入等待时刻比较；种类上限提到 1024，Lua 边界用 `%.0f` 避免精度丢失。本项目生产代码未使用 BullMQ 优先级与限流 | 201 个优先级任务用例仍通过 |
| A6 | 超时后后台扫描仍继续 | 统计开始时设截止时刻，事件流分页循环超时即停并按退回值估计 | 代码审查 |
| A7 | 延迟转入用例到期时刻≈转入时刻，退回值也能通过 | 改为创建于 5 分钟前、理论到期在 5 分钟后，提前手动转入；断言等待 ≥250ms 且 <10s | 跳过事件流直接用退回值时用例失败（等待 0） |

另：全量测试并行负载下 16 的 `acceptance-panel.spec.tsx` R3-S01 两次因 `waitFor` 默认 1 秒超时失败（单独运行通过，与本次改动无关），`apps/web/test/setup.ts` 将 Testing Library 异步等待上限设为 3 秒。

第 3 轮修复后验证（2026-12-22）：`pnpm typecheck` 17/17、`pnpm lint` 17/17；`pnpm test` 18/18 全部通过（api 341、web 70、worker 115 等）；`pnpm test:e2e` 50 通过。

### 第 4 轮（Codex，用户授权；不通过：G2-3、G2-4、A6、A7 通过，早期各项无退化；剩余 1 严重、1 一般、2 建议，全部核实属实）

| 编号 | 问题 | 处理 | 回归证据 |
|---|---|---|---|
| S3-1 | 换号后缓存已移除，但持续挂载的页面（观察者仍持有旧结果、查询键无用户 ID）继续显示上一个用户的任务 | `RequireAuth` 子树按用户 ID 设 `key`，换号时整体重新挂载。已核对：页头只读会话，公开页面的个人化查询（市场详情）已按用户分键，私有页面都在 `RequireAuth` 下 | `session-cache.spec.tsx` 新增“任务列表持续挂载、聚焦后会话重取为 B”用例（生产 `createQueryClient`）；去掉 key 时用例失败 |
| G5 | 全局 `refetchOnWindowFocus: false`，普通页面聚焦不会重新校验会话，发现不了其他标签页换号 | `useSession` 设 `refetchOnWindowFocus: 'always'` | 同上用例断言聚焦后 `/users/me` 第二次请求；去掉该配置时用例失败 |
| A8 | 优先级计数 32 位回绕后，同一优先级内只取第一个正计数候选可能漏掉回绕前的旧任务 | **不修复，记录边界**：本项目生产代码未使用 BullMQ 优先级与限流（优先级集合恒为空）；回绕需同一队列累计约 43 亿次优先级入队。若将来启用优先级，再增加跨回绕候选与测试 | — |
| A9 | 优先级候选最多可达 52,224 个且超时后仍会读取 | 候选总数上限 200（`PRIORITY_CANDIDATES`），超过截止时刻不再读取任务 | 代码审查；201 个优先级任务用例仍通过 |

第 4 轮修复后验证（2026-12-22）：`pnpm typecheck` 17/17、`pnpm lint` 17/17；`pnpm test` 18/18 全部通过（api 341、web 71 等）；`pnpm test:e2e` 50 通过。

### 第 5 轮（Codex，用户授权；不通过：S3-1、A9 通过、A8 暂缓理由成立，早期各项无退化；剩余 0 严重、2 一般、2 建议，全部核实属实，均已处理）

| 编号 | 问题 | 处理 | 回归证据 |
|---|---|---|---|
| G6 | 聚焦发出的旧会话请求晚到：401 经全局处理清掉刚登录的 B；200 把重置密码后清空的会话恢复成 A | ① `setSessionUser` 写入前 `cancelQueries(SESSION_KEY)`（同步回滚并中止 HTTP，旧结果作废）；② `fetchSession` 传入查询 `signal`，并以 `skipAuthExpiry` 不触发全局 401 处理（401 只表示未登录，由会话结果表达，身份变化由监听器清缓存） | `session-cache.spec.tsx` 两例（模拟 fetch 忽略 signal，最坏情况）；去掉取消时两例失败，去掉 `skipAuthExpiry` 时 401 用例失败 |
| G7 | 同一账号后台校验失败（5xx）时守卫进入错误分支，卸载页面丢失未提交内容 | `RequireAuth` 只在尚无身份时显示错误页；已有身份时保留子树，顶部提示“暂时无法确认登录状态”并可重试；确认 401（会话为空）或换号时才清理 | 用例：输入未提交内容 → 聚焦 500 → 提示出现、内容保留 → 恢复后提示消失、内容仍在；改回旧分支时失败 |
| A10 | 候选上限只在 Node 侧截断，Lua 仍可能返回大量 ID | 上限作为 `ARGV[1]` 传入 Lua，达到即停 | 代码审查；201 个优先级任务用例仍通过 |
| A11 | 页头通知查询键不含用户（在登录守卫之外） | 通知查询键加用户 ID、无会话不请求；页头通知铃与积分徽标按用户 ID 设 key | 全量前端测试（Codex 已验证布局换号未泄露） |

第 5 轮修复后验证（2026-12-22）：`pnpm typecheck` 17/17、`pnpm lint` 17/17；`pnpm test` 18/18 全部通过（api 341、web 74 等）；`pnpm test:e2e` 50 通过。

### 第 6 轮（Codex，用户授权，范围限定为第 5 轮修复及其回归；不通过：G6、G7 通过，历史各项无退化；范围内 0 严重、1 一般、1 建议，均已修复；另列后续事项 2 项）

| 编号 | 问题 | 处理 | 回归证据 |
|---|---|---|---|
| G8 | 第 5 轮 A11 给页头通知铃与积分徽标设了相同的 `key={user.id}`，同级重复 key 致换号后旧通知铃残留（显示上一账号未读数） | 两个 key 区分为 `notifications-${id}` / `credits-${id}` | `session-cache.spec.tsx` 完整 `AppLayout` A → B → 游客用例（未读数 7 → 2 → 无通知铃，且无重复 key 警告）；改回相同 key 时失败 |
| A12 | Lua 只在外层检查候选上限，组内追加仍可超过 200 | 零计数查询 `LIMIT math.min(50, cap - #out)`，追加正计数候选前再检查 | 代码审查（Node 侧 `.slice` 仍保底） |
| 后续 F1 | 普通接口 401 的全局失效处理未取消在途会话请求，旧 A 可恢复已失效会话（既有问题） | 顺手修复：全局失效处理写入 `null` 前同样 `cancelQueries(SESSION_KEY)` | `session-cache.spec.tsx` F1 用例；去掉取消时失败 |
| 后续 F2 | A8 优先级计数回绕 | 维持暂缓（见第 4 轮） | — |

第 6 轮修复后验证（2026-12-22）：`pnpm typecheck` 17/17、`pnpm lint` 17/17；`pnpm test` 18/18 全部通过（api 341、web 76 等）；`pnpm test:e2e` 50 通过。

### 第 7 轮（Codex，用户授权，范围限定为 G8、A12、F1：通过，0 严重、0 一般、0 建议）

G8 页头 key 唯一、A → B → 游客正常；A12 Lua 上限在 Lua 5.1.5 下对 `cap = -1…260`、空集合、201 任务模拟全部正确；F1 401 后旧会话响应无法恢复失效身份。G8、F1 反向测试均按预期失败。后续事项见 task.md。

## 待确认项

1. 默认统计范围近 30 天；任务按创建时间归属范围（假设，已实现）。
2. 多角色默认视图：开发者优先，其次管理员（假设，已实现，可切换）。
