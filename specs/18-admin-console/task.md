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
- [ ] TASK-005 管理端页面
  - 关联：全部 REQ；DES-005
  - 前置依赖：TASK-002、TASK-003、TASK-004（接口契约确定后可并行）
  - 验证：`e2e/admin.spec.ts`。

## 进度

- 2026-12-22 第一批（TASK-001～004）开发完成：`pnpm typecheck` 17/17、`pnpm lint` 通过；`pnpm test` 各包通过（worker 首轮 `artifact-ingest` 1 例 beforeEach 重置库超时，单独与整包复跑均通过，判定偶发）、API 368/368、worker 126/126；`pnpm test:e2e` 50/50。待 Codex 第 1 轮 CR。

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

### 后续事项

- 健康总览按 Agent 并行调用 `metricsSummary`、举报列表读取入选评价的全部举报：改为数据库侧聚合与每组限量（CR A-03）。去处：[26 分析与运营后台](../26-analytics-admin-ops/task.md)。
- 权限矩阵测试扩展为逐接口（含详情与全部 POST）的完整角色矩阵（CR A-01）。去处：第二批 TASK-005 一并补齐。
- 取消后保留为记录的迟到结果文本（节点 CANCELLED 但 outputText 仍保存并在执行面板展示）用户是否可读、是否构成收费边界（第 2 轮）。去处：[13](../13-job-dispatch/task.md) / [16](../16-acceptance-reviews/task.md) 明确口径。
- `since` 是否也作用于当前状态类告警（结果不明、投递失败、离线）（第 2 轮）。去处：第二批 TASK-005 页面确定交互时一并定。
- 核对补投扫描在大规模积压下的执行计划与索引评估（第 2 轮）。去处：[26](../26-analytics-admin-ops/task.md)。
- 核对补投扫描补“超过 100 条积压、前 100 条都有近期投递”的回归测试（第 3 轮 R3-A01，需构造 101 个调用）。去处：第二批 TASK-005 一并补。
- 核对写回在 `finishReconcile` 返回 false 时整体回滚的注入测试（第 3 轮 R3-A02；锁内复核后该分支只作防御，需测试钩子注入）。去处：第二批 TASK-005 一并补。
- 开发者自主恢复（resume）在事务外检查身份，与撤销并发时可能重新发布（第 3 轮，既有问题）。去处：[07](../07-agent-registry/task.md)，按 18 R2-I01 同样的锁顺序修复。
- 越权审计 Lua 窗口补键值、TTL、并发首次请求、窗口过期重新开窗的断言（定点复验建议 02）。去处：第二批 TASK-005 一并补。
