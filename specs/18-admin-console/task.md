# 18 管理后台（基础） — 任务

前置目录：[06](../06-developer-center/task.md)、[07](../07-agent-registry/task.md)、[13](../13-job-dispatch/task.md)、[16](../16-acceptance-reviews/task.md)、[10](../10-service-governance/task.md)、[11](../11-pricing-rewards/task.md)。

- [x] TASK-001 权限矩阵与审计拦截
  - 关联：REQ-001；DES-001
  - 前置依赖：[06 TASK-001](../06-developer-center/task.md)
  - 验证：`admin-access.int-spec.ts`。
- [x] TASK-002 用户、开发者审核与 Agent 审核/禁用
  - 关联：REQ-002、REQ-003；DES-002
  - 前置依赖：TASK-001；[06 TASK-002](../06-developer-center/task.md)；[07 TASK-003](../07-agent-registry/task.md)
  - 验证：`admin-review.int-spec.ts`。
- [x] TASK-003 执行查询、受控取消、未知结果核对与健康总览
  - 关联：REQ-004、REQ-005；DES-003
  - 前置依赖：TASK-001；[13 TASK-008](../13-job-dispatch/task.md)；[10 TASK-001](../10-service-governance/task.md)
  - 验证：`admin-runs.int-spec.ts`、worker `reconcile.int-spec.ts`、`workflow-run.int-spec.ts`（模板任务核对）。
- [x] TASK-004 积分、人工处理、举报、告警与审计查询
  - 关联：REQ-006、REQ-007、REQ-008；DES-004
  - 前置依赖：TASK-001；[16 TASK-003](../16-acceptance-reviews/task.md)、[16 TASK-005](../16-acceptance-reviews/task.md)；[11 TASK-004](../11-pricing-rewards/task.md)
  - 验证：`admin-ops.int-spec.ts`。
- [x] TASK-005 管理端页面
  - 关联：全部 REQ；DES-005
  - 前置依赖：TASK-002、TASK-003、TASK-004（接口契约确定后可并行）
  - 验证：`e2e/admin.spec.ts`。
  - 证据：`pnpm typecheck` 17/17、`pnpm lint` 通过；`pnpm test` 全部通过（API 379/379、worker 141/141、web 100/100、其余包全过）；`pnpm test:e2e` 52/52（含 `e2e/admin.spec.ts` 2 例）；Codex 第二批第 4 轮定点复验通过（2026-12-23）；页面单元测试 `test/admin-console.spec.tsx` 23/23。

## 进度

- 2026-12-22 第一批（TASK-001～004）开发完成：`pnpm typecheck` 17/17、`pnpm lint` 通过；`pnpm test` 各包通过（worker 首轮 `artifact-ingest` 1 例 beforeEach 重置库超时，单独与整包复跑均通过，判定偶发）、API 368/368、worker 126/126；`pnpm test:e2e` 50/50。待 Codex 第 1 轮 CR。
- 2026-12-22 第一批 CR 通过并提交（c8ff684）。
- 2026-12-22 第二批（TASK-005）开发完成，待 Codex 第二批第 1 轮 CR：
  - 页面：`/admin` 布局按 `ADMIN_PERMISSIONS` 显示 11 个分区菜单（用户、开发者审核、Agent 审核、执行查询、未知结果、健康、积分、人工处理、举报、告警、审计），分区路由按同一权限守卫；所有写操作弹窗必填理由（5–500 字符，与接口同一校验），失败保留弹窗与输入并显示请求 ID；判定成功的核对在列表中每 5 秒刷新直到生效或不生效。
  - 17 工作台管理员卡片跳转：可用率 → 健康；范围内失败调用/结果不明 → 未知结果（带同样的日期范围）；积分一致性告警 → 告警（对账差异、含已确认、起点为范围起始日）。活动执行跨多个状态，没有对应筛选，不跳转。
  - 接口只增：`GET /admin/invocations` 增加 `from`/`to`（按调用创建时间，与 10 平台结果计数同一时间口径）。
  - `since` 口径确定：只作用于有时间窗的类别（执行失败、凭据鉴权失败、对账差异）；结果不明、投递失败、服务离线是当前状态，不受起点影响，页面注明。
  - 第一批后续事项中归入第二批的 5 项已补测试（见下方后续事项标注）。
  - 验证：`pnpm typecheck` 17/17、`pnpm lint` 通过；`pnpm test` 全部通过（API 378/378、worker 141/141、web 85/85、其余包全过）；`pnpm test:e2e` 52/52（首次运行 workflow-template 1 例失败：admin.spec 发布的断连桩服务与不可达服务具备 text.copywrite 能力、被之后按能力匹配的用例选中；已改为 admin.spec 结束时暂停本文件发布的服务，复跑 52/52）。
- 2026-12-22 第二批第 1 轮 CR 修复完成（见 CR 记录）：`pnpm typecheck` 17/17、`pnpm lint` 通过；`pnpm test` 全部通过（API 379/379、worker 141/141、web 89/89、contracts 71、database 129、tools 136、gateway 96、governance 22、workflow-engine 20、agent-runtime 13+8 跳过，无 unhandled error）；`pnpm test:e2e` 52/52（首次 1 例失败：审计结果断言误把敏感读取 `admin.read.*` 也算进来，读取审计按设计不带 result，收窄为写操作后复跑通过）。
- 2026-12-23 第二批经第 2～4 轮（第 3、4 轮用户授权）复验通过，TASK-005 验收完成：`pnpm typecheck` 17/17、`pnpm lint` 通过；`pnpm test` 全部通过（API 379/379、worker 141/141、web 100/100、其余包全过）；`pnpm test:e2e` 52/52（含 `e2e/admin.spec.ts` 2 例）；Codex 第二批第 4 轮定点复验通过（2026-12-23）。

## CR 记录

### 第 1 轮（Codex，不通过：4 严重、6 一般、3 建议）— 2026-12-22 已修复

| 编号 | 问题 | 处理 | 回归证据 |
|---|---|---|---|
| S-01 | 取消中调用超时/网络错误转结果不明时 Run 错误码是原始错误，核对成功后进入计费 | 取消来源改以 `runs.cancel_requested_at` 识别（错误码 `CANCEL_OUTCOME_UNKNOWN` 兼容）；`cancelRun` 直接转结果不明时补记取消时刻 | worker `reconcile.int-spec.ts`：真实 CANCEL_REQUESTED → 轮询超时（Run 错误码 AGENT_TIMEOUT）→ 核对失败/成功均按取消收尾不计费；等待重试直接取消路径 |
| S-02 | 取消后核对成功的节点写成 SUCCEEDED，模板任务部分交付/结算/奖励把它算作已交付 | 已请求取消或因取消结果不明时，节点结果保留为记录、节点记 CANCELLED（`RESULT_AFTER_CANCEL`），部分交付/结算/奖励只按 SUCCEEDED | `workflow-run.int-spec.ts` CR S-02 两例：有已交付节点（结算明细与奖励只含 q）、无交付节点（任务取消、冻结全部释放） |
| S-03 | 判定失败后恢复器把待核对占用当作可释放，远端仍可能执行 | 恢复器 SQL 与逐条判断把 `FAILED + RECONCILED_FAILED` 与 UNKNOWN 同样保留到安全过期（`reconciliations.mayStillExecute`，COALESCE 防 NULL） | `reconcile.int-spec.ts`：EXPIRED_PENDING_RECONCILE 在安全过期前两轮保持、之后释放 |
| S-04 | 管理员调整业务键可占用系统流水键；冲正重放不校验 | 仓储拒绝 `signup/hold/settle/release/reversal:` 前缀；冲正重放必须是对应原流水的 REVERSAL，否则 IDEMPOTENCY_CONFLICT | `admin-ops.int-spec.ts` CR S-04 |
| I-01 | 补投与原任务并发时同一核对多次查询 | 新迁移 `20261228090000_reconcile_claim`（claim_token、claimed_until）；查询前认领、写回以令牌为条件；恢复器只补投未认领或认领过期的 | `reconcile.int-spec.ts` 两例：并发只查询一次；认领过期被他人认领后原结论不写回 |
| I-02 | 越权管理写操作无审计 | RolesGuard 拒绝时对 `@AdminAction` 接口写 `admin.<动作>`（结果 FORBIDDEN） | `admin-access`、`admin-review` |
| I-03 | 业务提交后审计写入失败被报告为操作失败 | 拦截器分离业务异常与审计异常（审计失败只记日志）；管理取消在取消事务内写领域审计 `run.cancel`（理由、前后状态） | `admin-runs.int-spec.ts` CR I-03 |
| I-04 | 审计请求摘要无白名单 | 请求体/查询按字段白名单记录，字符串截断 200；证据只在领域审计 | `admin-access.int-spec.ts` CR I-04 |
| I-05 | 撤销后审核中的首次发布仍可通过、已禁用服务解除后恢复发布 | 发布审核在 Agent 行锁内复核开发者身份；撤销时已禁用服务的禁用前状态改为 PAUSED；解除禁用时开发者失效则恢复为 PAUSED | `admin-review.int-spec.ts` CR I-05 |
| I-06 | includeAcked=false 被解析为 true；缺 since；先限量后过滤已确认 | 显式解析 true/false；实现 since；每类告警在 SQL 中先排除已确认再 LIMIT | `admin-ops.int-spec.ts` CR I-06 |
| A-01 | 幂等重放与首次成功都记 SUCCEEDED | 响应 `replayed: true` 时管理审计结果记 REPLAYED；逐接口完整角色矩阵见后续事项 | — |
| A-02 | 评分重算测试没验证效果 | 断言重算任务实际投递（隐藏、恢复各一次）与公开评价列表的隐藏/恢复 | `admin-ops.int-spec.ts` |
| A-03 | 恢复扫描与健康查询规模 | 核对补投扫描加认领过滤与稳定排序；健康与举报聚合下推见后续事项 | — |

修复后验证：`pnpm typecheck` 17/17、`pnpm lint` 通过；`pnpm test` 全部通过（API 374/374、worker 131/131、其余包全过）；`pnpm test:e2e` 50/50（第一次运行 auth.spec 一例 30 秒超时，单独 8/8、整套复跑 50/50，与本次改动无关）。

### 第 2 轮（Codex，不通过：3 严重、3 一般、2 建议）— 2026-12-22 用户授权修复并做第 3 轮

第 1 轮验收：S-03、S-04、I-03、A-02 通过；I-04、I-06 基本通过；S-01、S-02、I-01、I-05、I-02、A-01、A-03 未完全通过（见下表）。修复前把“取消 / 结果不明 / 核对 / 产物入库”的状态组合整体梳理一遍（在途分支迟到成功或失败、产物校验失败、非取消结果不明、单服务与模板、恢复器补投），确认每条路径都会收口到终态。

| 编号 | 问题 | 处理 | 回归证据 |
|---|---|---|---|
| R2-S01 | 工作流失败/超时转结果不明也用 `CANCEL_OUTCOME_UNKNOWN`，兼容错误码把未取消的任务按取消收尾、漏计费 | 取消来源只认 `cancel_requested_at`；编排器改用独立错误码 `WORKFLOW_OUTCOME_UNKNOWN` | `workflow-run.int-spec.ts` R2-S01（超时停止 → 核对 p 成功、q 失败 → 部分交付、结算与奖励只含 p）；`admin-runs.int-spec.ts`（只有错误码没有取消请求按失败收尾） |
| R2-S02 | 认领检查未锁行、写回失败不回滚 | `lockClaim`：锁 Run 后 `FOR UPDATE` 锁核对行并校验 PENDING、令牌、未过期（数据库时钟）；`finishReconcile` 失败抛 `ClaimLostError` 回滚整个事务；`claimReconcile` 改用数据库时钟 | `reconcile.int-spec.ts` R2-S02（写回期间认领到期，他人重新认领被阻塞并在提交后失败；已过期不能写回） |
| R2-S03 | 取消时入库中的节点作废产物后仍开放，其他分支核对后 Run 永远结果不明、冻结不释放 | 入库各入口（逐个产物、闸门、校验失败、收尾）在取消或因取消结果不明时调用 `closeCancelledNode`：作废剩余产物、节点立即 CANCELLED（`RESULT_AFTER_CANCEL`）并记事件，再按 13/18 规则收尾；恢复器补投可收口遗留节点 | `workflow-run.int-spec.ts` R2-S03 三例（另一分支核对成功/失败、遗留状态由恢复器收口；断言 Run/任务取消、冻结全部释放、一条释放流水） |
| R2-I01 | 撤销与首次发布并发仍可能留下已发布服务 | 审核发布与解除禁用先 `FOR SHARE` 锁开发者申请行再锁 Agent（与撤销“申请行 → Agent”同序） | `admin-review.int-spec.ts` R2-I01（4 次并发：撤销后服务不处于已发布） |
| R2-I02 | 积分调整重放仍记 SUCCEEDED | 服务返回 `created`，接口响应带 `replayed` | `admin-ops.int-spec.ts`（两次管理审计 SUCCEEDED、REPLAYED） |
| R2-I03 | 越权审计可被普通用户持续触发写库 | 按“操作者 + 动作”60 秒窗口只写首条（元数据 `windowSec`），其余计数记日志；资源 ID 截断；Redis 不可用时照常写 | `admin-access.int-spec.ts`（重复越权只 1 条） |
| R2-A01 | 开发者审核版本号未进审计白名单 | 加入 `revision` | — |
| R2-A02 | 核对补投扫描队头阻塞 | 认领与近期投递条件下推到 SQL、LIMIT 之前 | `reconcile.int-spec.ts` 补投用例 |

修复后验证：`pnpm typecheck` 17/17、`pnpm lint` 通过；`pnpm test` 全部通过（API 375/375、worker 136/136、其余包全过）；`pnpm test:e2e` 50/50。

### 第 3 轮（Codex，不通过：第 2 轮 8 项中 7 项通过；1 严重）— 2026-12-22 已修复

| 编号 | 问题 | 处理 | 回归证据 |
|---|---|---|---|
| R3-S01 | 旧版直接取消留下的结果不明 Run 只有错误码、没有取消时刻，新规则下核对成功会被交付计费 | 迁移 `20261228100000_cancel_origin_backfill`：错误信息以“工作流已停止”开头的改为 `WORKFLOW_OUTCOME_UNKNOWN`；其余 `CANCEL_OUTCOME_UNKNOWN` 补记取消时刻（来源不明按取消，宁可少收不可错收）；可重复执行 | worker `reconcile.int-spec.ts` R3-S01 三例（旧版取消 → 按取消收尾不计费；旧版工作流停止 → 正常交付待验收；来源不明按取消、迁移幂等） |
| R3-I01 | 越权重复计数窗口与审计窗口不一致、INCR/EXPIRE 非原子 | 单键 Lua 脚本原子“开窗或计数” | `admin-access.int-spec.ts` |

修复后验证：`pnpm typecheck` 17/17、`pnpm lint` 通过；`pnpm test` 全部通过（API 375/375、worker 139/139）；`pnpm test:e2e` 50/50。

### R3-S01 定点复验（用户授权）— 2026-12-22 通过

R3-S01、R3-I01 通过，无新增严重/一般问题。采纳建议 01：来源不明用例断言回填值等于原 `updated_at`，并核对成功后按取消收尾、冻结释放（reconcile.int-spec.ts 15/15）。建议 02（Lua 窗口的键值/TTL/并发断言）列入后续事项。第一批 TASK-001～004 验收完成。

### 第二批第 1 轮（Codex，不通过：2 严重、6 一般、4 建议）— 2026-12-22 已修复

| 编号 | 问题 | 处理 | 回归证据 |
| --- | --- | --- | --- |
| S-01 | Agent 审核可能提交比查看时更新的版本 | 打开审核弹窗时记录 `draftRevision`/`reviewRound`；详情刷新后与快照不一致则提示并阻止通过/驳回；详情加载中或出错时禁用操作按钮 | web `admin-console.spec.tsx` S-01 |
| S-02 | 切换用户后流水表短暂显示上一个用户的行，可对其冲正 | 流水/奖励占位数据只在同一主体内保留；冲正弹窗显示用户 ID 与流水 ID；占位或刷新中禁用冲正 | web S-02 |
| I-01 | 工作台失败/结果不明跳转与卡片计数口径不一致 | 10 新增 `platformOutcomeInvocationIds`（与 `platformOutcomeCounts` 同一 SQL）；`GET /admin/invocations` 增加 `outcome=failed\|unknown`（与 `status` 互斥）；工作台跳转改用 `outcome` | API `admin-runs.int-spec.ts`（与计数一致、精确边界、+08:00、游标、互斥 400）；E2E |
| I-02 | 告警跳转无法还原卡片的日期范围 | 告警增加 `until`（作用于有时间窗的类别）；页面增加截止日期与“每类最多显示最近 100 条”说明；卡片跳转带 `since`/`until` | API `admin-ops.int-spec.ts` until 用例 |
| I-03 | Agent 审核缺少审核材料 | 审核详情增加开发者（名称/状态）、主机归属状态、能力、输入输出 Schema、数据政策说明；只显示主机，不显示完整地址 | API `admin-review.int-spec.ts`；E2E |
| I-04 | 管理操作后用户自己的积分缓存不刷新 | 取消、核对、调整、冲正、人工处理成功后同时失效 `credits`、`jobs` 缓存 | 代码核对 |
| I-05 | 详情 403 后仍显示旧数据与操作 | `DetailError`：403 显示无权限并刷新会话，出错时不保留旧数据与操作按钮 | web I-05 |
| I-06 | E2E 跨用例污染、审计与退款断言弱 | 本文件服务改用其他用例都不用的能力 `code.generate`，每个用例结束（`afterEach`，无论成败）暂停；审计按资源 ID（调用 ID、用户 ID）、操作者与 `result: SUCCEEDED` 断言；退款断言可用额回到冻结前 + 冻结额与本次运行的 RELEASE 流水 | `pnpm test:e2e` 52/52 |
| A-01 | 管理查询缓存键不含操作者 | 不采纳：换号时 `clearPrivateQueries` 清除全部非公开查询，且 RequireAuth 按身份重挂载，键内再带操作者是重复隔离 | — |
| A-02 | 双击重复提交、业务键复用 | 弹窗同步提交锁；每次打开生成新的业务键，失败重试沿用同一键；每次打开挂载独立表单实例（共用实例会把上一次的输入与业务键带到下一次） | web A-02（双击 1 次请求、失败重试同键、取消重开换键） |
| A-03 | 权限矩阵允许 5xx；缺日期精确边界 | 允许角色只接受 200/204/400/404/409；补边界用例 | API `admin-access.int-spec.ts`、`admin-runs.int-spec.ts` |
| A-04 | ID 输入框与网址不同步 | `IdSearch` 按网址值重挂载、UUID 校验并提示 | web 用例 |

回归中另发现 14 `run-stream.service.ts` 心跳的既有竞态：会话关联读取时用户行已被删除（测试清库）则 `s.user` 为 null，心跳抛错成为未处理的 Promise 拒绝，使 API 整包以 1 个 unhandled error 失败（379 例均通过）。已按会话失效关闭，并为心跳定时器加错误捕获（delivery.int-spec.ts 14/14）。

验证：见进度。

### 第二批第 2 轮（Codex，不通过：0 严重、2 一般、2 建议）— 2026-12-23 用户授权修复并做第 3 轮定点复验

S-01、S-02 等 10 项通过，A-01 不采纳理由被接受；I-04、I-05 未完整闭环，A-04 部分通过。

| 编号 | 问题 | 处理 | 回归证据 |
| --- | --- | --- | --- |
| R2-I01 | 判定成功的核对由 Worker 异步生效，提交时的缓存失效早于退款/结算，之后不再刷新个人积分 | `GET /admin/invocations` 增加 `id`（与 `outcome` 互斥）；提交返回 PENDING 时记入管理缓存的跟踪列表，管理后台布局上的 `useReconcileWatcher` 按调用 ID 每 3 秒查询，核对离开 PENDING（或被新核对取代）后再次失效 `credits`、`jobs` 与相关管理缓存并结束跟踪；切换分区不中断，换号随私有缓存清除 | API `admin-runs.int-spec.ts`（id 筛选、互斥 400、非法 id 400）；web R2-I01（提交后失效 1 次 → 切到审计页 → 生效后再失效 credits/jobs → 停止查询） |
| R2-I02 | 详情刷新失败后已打开的确认弹窗仍能提交 | `ReasonModal` 增加 `blocked`/`waiting`：不可执行时显示原因并禁用确认，刷新中禁用确认，提交前与异步校验后按最新值（含弹窗是否仍打开）再检查；Agent 审核与执行取消在详情出错时关闭弹窗，详情不可用、对象已变化、状态不再适用（非审核中、已禁用/未禁用、执行已结束）时阻止 | web R2-I02（审核弹窗 403、500；刷新中禁用后恢复；取消弹窗 500），S-01 改为断言确认按钮禁用 |
| R2-A01 | IdSearch 网址切换后残留错误提示 | 校验状态移入按网址值重挂载的子组件 | web R2-A01 |
| R2-A02 | 平台结果列表缺少匹配游标顺序的索引 | 无执行计划证据，列入后续事项 | — |

验证：`pnpm typecheck` 17/17、`pnpm lint` 通过；`pnpm test` 全部通过（API 379/379、worker 141/141、web 95/95、其余包全过）；`pnpm test:e2e` 52/52。

### 第二批第 3 轮定点复验（Codex，不通过：0 严重、2 一般、2 建议）— 2026-12-23 用户授权修复并做第 4 轮定点复验

R2-I02、R2-A01 通过；R2-I01 正常路径通过，但新增的核对跟踪引入 2 个一般问题（本人自查遗漏出错路径与换号两种情况）。

| 编号 | 问题 | 处理 | 回归证据 |
| --- | --- | --- | --- |
| R3-I01 | 跟踪查询持续出错（如降权后 403）时无限轮询 | 跟踪查询自行捕获错误：400/401/403/404 立即停止；其他错误按 3 秒 × 2^失败次数退避（上限 30 秒），连续 5 次停止；停止时状态未知，保守失效积分、任务与相关管理缓存 | web R3-I01（403 只查 1 次后停止并刷新；500 后间隔 ≥ 6 秒重试、恢复后结束）；去掉 403 停止逻辑后用例失败 |
| R3-I02 | 换号后在途提交把旧账号的跟踪写入新账号缓存 | 跟踪键与状态键带用户 ID；提交前记录提交人，返回后当前登录的不是提交人则不写入 | web R3-I02（提交未返回时换号，返回后两个账号都没有跟踪、不发查询）；去掉提交人核对后用例失败 |
| R3-A01 | API 测试无法证明 id 条件生效 | 两条同状态调用分别按 ID 查询；不存在的合法 UUID 返回空 | API `admin-runs.int-spec.ts` 10/10 |
| R3-A02 | jobs 二次失效未独立证明；终止分支缺测试 | `jobs` 与 `credits` 都断言 1 → 2；补“被新核对取代”“调用不存在”两个终止分支 | web R2-I01 及两个分支用例 |

验证：`pnpm typecheck` 17/17、`pnpm lint` 通过；`pnpm test` 全部通过（API 379/379、worker 141/141、web 100/100、其余包全过）；`pnpm test:e2e` 52/52。

### 第二批第 4 轮定点复验（Codex，通过）— 2026-12-23

R3-I01、R3-I02 通过，R3-A01、R3-A02 测试补强有效；无严重、一般问题。建议 R4-A01（连续失败上限、30 秒封顶、成功后计数归零的自动化用例）列入后续事项。第二批 TASK-005 验收完成。

### 后续事项

> 2026-12-23 未完成的 9 项已同步写入去处目录 task.md 的「后续事项（来自其他目录）」：07（2 项）、13 / 16（1 项）、14（1 项）、26（5 项）。

- 平台结果列表（`platformOutcomeInvocationIds`）按 `(created_at, id)` 排序加派生分类，缺少对应索引；用真实规模数据跑 `EXPLAIN (ANALYZE, BUFFERS)` 评估部分索引与原始状态预过滤（第二批 R2-A02）。去处：[26](../26-analytics-admin-ops/task.md)。
- 审核详情接口仍返回完整草稿与历史版本快照，可收敛为专用审核 DTO（第二批第 2 轮后续）。去处：[07](../07-agent-registry/task.md)。
- 事件流心跳数据库查询持续异常时的关闭条件（第二批第 2 轮后续）。去处：[14](../14-realtime-artifacts/task.md)。
- 核对跟踪只在管理后台布局挂载时工作，整页刷新或离开后台后不再跟踪；大量核对中条目时每条独立轮询、无并发限制（第二批第 3 轮后续）。去处：[26](../26-analytics-admin-ops/task.md)（按实际积压量评估批量查询或提升到登录态布局）。
- 核对跟踪补自动化用例：连续 500 直到停止、`500 → 500 → PENDING → 500` 验证退避序列与计数归零（第二批 R4-A01）。去处：[26](../26-analytics-admin-ops/task.md)（与核对跟踪的批量化一并处理）。
- 健康总览按 Agent 并行调用 `metricsSummary`、举报列表读取入选评价的全部举报：改为数据库侧聚合与每组限量（CR A-03）。去处：[26 分析与运营后台](../26-analytics-admin-ops/task.md)。
- ~~权限矩阵测试扩展为逐接口（含详情与全部 POST）的完整角色矩阵（CR A-01）~~。第二批已补：`admin-access.int-spec.ts` 逐接口矩阵（32 个接口 × 4 角色 + 未登录），并以应用注册的路由表核对矩阵覆盖全部 `/admin` 接口。
- 取消后保留为记录的迟到结果文本（节点 CANCELLED 但 outputText 仍保存并在执行面板展示）用户是否可读、是否构成收费边界（第 2 轮）。去处：[13](../13-job-dispatch/task.md) / [16](../16-acceptance-reviews/task.md) 明确口径。
- ~~`since` 是否也作用于当前状态类告警~~。第二批已定：不作用（当前状态类问题未解除就一直显示），页面注明；`admin-ops.int-spec.ts` 断言起点设在未来时投递失败告警仍显示。
- 核对补投扫描在大规模积压下的执行计划与索引评估（第 2 轮）。去处：[26](../26-analytics-admin-ops/task.md)。
- ~~核对补投扫描超过 100 条积压的回归测试（R3-A01）~~。第二批已补：worker `reconcile-rollback.int-spec.ts`（101 条，前 100 条有近期投递，第 101 条被补投）。
- ~~`finishReconcile` 返回 false 时整体回滚的注入测试（R3-A02）~~。第二批已补：worker `reconcile-rollback.int-spec.ts`（模块替换注入：真实条件更新已写入后报告失败，断言业务与核对记录都未提交；认领到期后重新生效）。
- 开发者自主恢复（resume）在事务外检查身份，与撤销并发时可能重新发布（第 3 轮，既有问题）。去处：[07](../07-agent-registry/task.md)，按 18 R2-I01 同样的锁顺序修复。
- ~~越权审计 Lua 窗口断言（定点复验建议 02）~~。第二批已补：`admin-access.int-spec.ts`（并发 6 个首次请求只写 1 条、键值与 TTL、计数不延长窗口、过期重新开窗、动作与操作者独立）。
