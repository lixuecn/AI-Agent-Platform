# 18 管理后台（基础） — 设计

## 技术背景

- 角色与守卫：`@Roles` + `RolesGuard`，角色每次请求从数据库读取（02/06）；`AuditService.record` 只追加、元数据写入前脱敏、自带 requestId（02 DES-006）；`AdminAccessInterceptor`（02，敏感读取审计的雏形）。
- 已有管理接口：07 `/admin/agents`（审核队列、详情、approve、reject、disable、enable），06 `/admin/developer-applications`（列表、review、revoke）。
- 已有服务方法（只缺接口）：02 `UserAdminService.disableUser/enableUser`；03 `CreditsService.adjust`、仓储 `credits.reverse/reconcile`；11 `rewards.reverseReward/reconcileRewards`；16 `acceptance.manualQueue/handleCase`、`reconcileSettlements/recordReconcileAlerts`（`reconcile_alerts`）、`ratings.report`（`review_reports`，`agent_reviews.status`）；13 `JobsService.cancel`、仓储 `runs.failRun/cancelRun/succeedRun/markUnknown`；10 健康（`agent_health_states/checks`）与调用指标。
- 状态机（contracts `jobs.ts`）已为 18 保留：Run `UNKNOWN_OUTCOME → SUCCEEDED/FAILED/CANCELLED`，Invocation `UNKNOWN → SUCCEEDED/FAILED`。
- 前端：antd 6 Table（无 ProTable）。测试：`pnpm test`、`pnpm test:e2e`。

## 用户确认的口径（2026-12-22）

1. 核对为“成功”必须查到服务方的实际结果：平台用同一调用向服务方查询一次（需要 externalTaskId，调用上没有时由管理员在证据中提供）；查到结果按正常成功流程交付并进入验收；查不到（不支持查询、查无此任务、仍在执行、服务方报告失败）则本次核对被拒绝，调用保持“结果不明”，管理员只能改判失败或继续等待。
2. 分两批交付并各自 CR：第一批后端 TASK-001～004，第二批页面 TASK-005。
3. 凭据鉴权失败告警从调用尝试记录派生（服务方返回 401/403 的尝试，按服务聚合），不新增告警表、不改 Worker。

## 设计项

- [x] DES-001 权限矩阵与审计（关联 REQ-001）
  - 权限矩阵（contracts `ADMIN_PERMISSIONS`，接口与页面共用）：

    | 能力 | ADMIN | REVIEWER | OPERATOR |
    |---|---|---|---|
    | 开发者申请审核、Agent 审核（队列/详情/通过/驳回） | ✓ | ✓ | |
    | Agent 禁用/解除、撤销开发者身份 | ✓ | | |
    | 用户查询与停用/启用 | ✓ | | |
    | Job/Run/Invocation 查询、受控取消、未知结果核对、健康总览、告警查看与标记 | ✓ | | ✓ |
    | 积分流水/调整/冲正/对账、人工处理、评价举报 | ✓ | | |
    | 审计日志查询 | ✓ | | |

  - 理由：所有管理写操作的请求体带 `reason`（5–500 字符，contracts `adminReasonSchema`）。已有接口统一：07 approve 与 06 review 的 `note`（审核意见，开发者可见）改为必填 5–500 并作为理由；07 reject 的 `note`、disable 的 `reason` 下限改为 5；07 enable 增加请求体 `{reason}`；06 revoke 的 `reason` 下限改为 5。
  - 审计：`@AdminAction('<动作>', { resource, sensitiveRead? })` 装饰器 + `AdminAuditInterceptor`：写操作在处理完成后（成功或失败）写一条 `admin.<动作>` 审计：操作者、资源类型/ID（路由参数）、requestId（AuditService 自带）、理由、脱敏后的请求摘要、结果（`SUCCEEDED` 或错误码）；敏感读取（用户详情、Run 详情、他人积分流水、审计日志查询）写 `admin.read.<资源>`。领域服务原有的同事务审计（如 `credits.adjust`、`user.disable`）保留，作为业务事实。
  - 脱敏：管理端响应 DTO 按白名单构造，不含凭据、用户附件与产物内容、输入/输出正文、外部原始响应；Attempt 只给状态码、错误类别/码、耗时。
  - 不绕过约束：管理写操作全部调用领域服务（幂等键、条件更新、状态机），不直接改状态列。
  - 实现说明：Nest 顺序为守卫 → 拦截器 → 管道，校验失败（400）也由拦截器记录 `VALIDATION_FAILED`；已有 06/07 接口加了 `@AdminAction`，因此除领域审计外还会多一条 `admin.*` 审计。错误码取 AppException 的 `code`、异常上的字符串 `code`，否则 `HTTP_<状态码>`。
  - 涉及文件：`packages/contracts/src/{admin,admin-reason}.ts`（新增）；`apps/api/src/admin/{admin.module,admin-action,cursor}.ts`（新增，拦截器在 `admin-action.ts`）。
  - 验证方式：`admin-access.int-spec.ts`（角色矩阵逐接口 403/200、理由校验 400、写操作与敏感读取的审计记录、响应无凭据与正文）。
  - 完成证据：CR 第 1～3 轮及 R3-S01 定点复验通过（2026-12-22，见 task.md CR 记录）；最终验证：`pnpm typecheck` 17/17、`pnpm lint` 通过、`pnpm test` 全部通过（API 375/375、worker 139/139）、`pnpm test:e2e` 50/50。 专项：`admin-access.int-spec.ts` 8/8；06/07 回归（developers、registry-lifecycle、agent-test）通过；`pnpm test:e2e` 50/50。
- [x] DES-002 用户、开发者与 Agent 审核（关联 REQ-002、REQ-003）
  - 用户：`GET /admin/users`（关键字=邮箱/昵称、角色、状态，分页）、`GET /admin/users/:id`（角色、积分账户、任务数、开发者状态）、`POST /admin/users/:id/disable|enable {reason}`（02 服务方法，不能停用自己与最后一个管理员）。
  - 开发者：沿用 06 接口（`/admin/developer-applications`）。撤销后其已发布 Agent 自动暂停：06 实际未实现（只是派发时按 DEVELOPER_INACTIVE 拒绝），18 在 `developers.service` 撤销事务内为该开发者的 PUBLISHED Agent 写 `pausedAt`，审计元数据记 `pausedAgents`。
  - Agent：沿用 07 接口；审核详情补充 `reviewDiff {baseVersion, changedFields}`（草稿经 `schemas.complete` 补默认值后，与当前发布版本快照逐字段做键序无关比较）与 `latestTest {passed, at, draftRevision, current}`（09 测试记录，`current` 表示是否针对当前草稿修订）。
  - 涉及文件：`apps/api/src/admin/admin-users.service.ts`（新增）；`user-admin.service.ts`（启用记录理由）；`registry.controller.ts`、`registry.service.ts`（差异与测试结果）；`developers.controller.ts`、contracts `developers.ts`、`registry.ts`（理由校验）。
  - 验证方式：`admin-review.int-spec.ts`。
  - 完成证据：CR 第 1～3 轮及 R3-S01 定点复验通过（2026-12-22，见 task.md CR 记录）；最终验证：`pnpm typecheck` 17/17、`pnpm lint` 通过、`pnpm test` 全部通过（API 375/375、worker 139/139）、`pnpm test:e2e` 50/50。 专项：`admin-review.int-spec.ts` 3/3、`admin-ops.int-spec.ts` 用户用例通过。
- [x] DES-003 执行查询、取消、未知结果核对与健康（关联 REQ-004、REQ-005）
  - 查询：`GET /admin/runs`（Job/Run/Invocation ID、用户、Agent、Run 状态、时间，游标分页）；`GET /admin/runs/:id`（节点、Assignment、Invocation 与 Attempt 摘要、事件摘要、冻结与费用）；`GET /admin/invocations`（状态筛选，含 UNKNOWN 待核对列表）。
  - 受控取消：`POST /admin/runs/:id/cancel {reason}` → 13 取消流程（复用 `JobsService` 的取消核心，管理员跳过“本人”检查）。
  - 未知结果核对：`POST /admin/invocations/:id/reconcile {resolution, evidence, externalTaskId?, reason}`。
    - 新表 `invocation_reconciliations`（调用、结论、证据、理由、操作者、状态 PENDING/APPLIED/REJECTED、拒绝原因、时间）；部分唯一索引保证同一调用最多一条 PENDING 或 APPLIED（已生效的核对再次提交 409；被拒绝的成功核对之后可以改判失败）。
    - failed：API 同一事务内锁 Run、条件更新调用 `UNKNOWN → FAILED`（`RECONCILED_FAILED`）、写 `invocation.reconciled` 事件、节点失败；记 APPLIED。占用不提前释放：服务方可能仍在执行，占用保持到安全过期后由恢复器释放（调用已不是 UNKNOWN）。
    - succeeded：调用上没有外部任务号且请求未提供时直接拒绝（INVALID_STATE）；否则记 PENDING 并投递 outbox `invocation-reconcile`（路由到 AGENT_STATUS 队列，去重键 `reconcile:<id>`）；Worker（`execution/reconcile.ts`）用同一调用向服务方查询一次状态：`succeeded` → 按正常成功流程（`completeSuccess`，产物入库、节点推进）写回、记 APPLIED；其他结果 → 记 REJECTED 与原因，调用保持 UNKNOWN。PENDING 超过丢失阈值时恢复器补投。
    - Run 收尾（database 仓储新增 `settleUnknownRun`，节点成功/失败的公共路径在 Run 为 UNKNOWN_OUTCOME 时调用）：仍有 UNKNOWN 或在途调用、或产物入库中的节点 → 保持；全部节点成功 → `succeedRun`（待验收）；否则 → 因用户取消转入结果不明的（以 `runs.cancel_requested_at` 为唯一依据，CR S-01 / R2-S01；历史记录由迁移 `20261228100000_cancel_origin_backfill` 补齐）按取消收尾，其余按失败收尾（`failRun`：模板任务有已交付节点时进入部分交付待验收，否则释放冻结）。产物入库闸门放开单服务任务的 UNKNOWN_OUTCOME（只有核对成功后才会出现）。因取消转入结果不明的 Run 核对成功时，与“已请求取消”一致：结果留作记录、节点记 CANCELLED（`RESULT_AFTER_CANCEL`）、产物不入库、按取消收尾不计费（`finalize.completeSuccess`、`artifacts.closeCancelledNode`）。模板任务因失败/超时停止而转结果不明使用独立错误码 `WORKFLOW_OUTCOME_UNKNOWN`。核对查询先认领（`claimReconcile`），写回在 Run 锁后锁核对行复核认领（`lockClaim`），失败整体回滚。
  - 健康：`GET /admin/health?status=`：各已发布 Agent 的健康状态、最近探测时间与结果、近 24 小时错误率与未知结果率（10 口径）、当前并发占用。
  - 涉及文件：`apps/api/src/admin/admin-runs.service.ts`（新增）；`packages/database`（迁移 `20261228080000_admin_console`、`repositories/reconciliations.ts`、`runs.settleUnknownRun/finishCancelled`）；`apps/worker`（`execution/reconcile.ts`、`finalize.ts`、`artifacts.ts`、`recovery.ts`、`queues/execution.ts`、`outbox/dispatcher.ts`）。
  - 验证方式：`apps/api/test/admin-runs.int-spec.ts`（接口、失败核对、409、审计含证据、取消转入结果不明）；`apps/worker/test/reconcile.int-spec.ts`（查到成功/仍在执行/服务方失败/外部任务号/产物入库/恢复补投/取消转入结果不明）；`workflow-run.int-spec.ts`（模板任务部分交付与核对）。
  - 完成证据：CR 第 1～3 轮及 R3-S01 定点复验通过（2026-12-22，见 task.md CR 记录）；最终验证：`pnpm typecheck` 17/17、`pnpm lint` 通过、`pnpm test` 全部通过（API 375/375、worker 139/139）、`pnpm test:e2e` 50/50。 专项：`admin-runs.int-spec.ts` 8/8、worker `reconcile.int-spec.ts` 8/8、`workflow-run.int-spec.ts` 38/38；worker 全量 126/126。
- [x] DES-004 积分、人工处理、举报、告警与审计查询（关联 REQ-006、REQ-007、REQ-008）
  - 积分：`GET /admin/credits/ledger?userId=`、`GET /admin/rewards/ledger?developerId=`；`POST /admin/credits/adjust {userId, delta, businessKey, reason}`（03 上限、唯一业务键、不得为负）；`POST /admin/credits/reverse {ledgerId, reason}`（03 冲正以原流水为幂等依据，不需要业务键）；`GET /admin/credits/reconcile`（03 账户差异 + 11 奖励差异 + 16 结算差异）。
  - 人工处理：`GET /admin/manual-cases` 返回 `{cases, disabledRuns}`：cases 为 16 的处理单（拒绝超限 `overLimit`、超期待验收）；禁用服务不会暂停 Run（未发出的调用失败退款，可能已执行的转入结果不明），因此 disabledRuns 列出“服务已禁用且 Run 结果不明”的执行，交由核对处理。`POST /admin/manual-cases/:id/handle {action, reason}`（16 `handleCase`，理由作为处理意见）；16 用户端处理单视图新增 `handlerNote`（平台处理后才返回），验收面板显示“平台处理意见”。
  - 举报：`GET /admin/review-reports`（按评价聚合）；`POST /admin/reviews/:id/hide|restore {reason}`（隐藏的评价不计入评分，触发评分重算）。
  - 告警：`GET /admin/alerts?kind=&since=`（默认近 7 天）：FAILED Run 按错误码聚合、UNKNOWN_OUTCOME Run、Outbox FAILED、凭据鉴权失败（Attempt 401/403 按服务聚合）、服务离线、对账差异（`reconcile_alerts`）；`POST /admin/alerts/ack {kind, key, reason}`（新表 `alert_acks`，唯一 (kind, key)，写审计）。
  - 审计查询：`GET /admin/audit-logs`（操作者、动作、资源类型/ID、时间，游标分页），只读，无修改/删除接口。
  - 举报实现：隐藏/恢复为条件更新 + 审计 `review.hide/restore`，之后投递评分重算任务（RATING_ROLLUP）。
  - 涉及文件：`apps/api/src/admin/admin-ops.service.ts`（新增）；迁移 `alert_acks`；`acceptance.service.ts`（handlerNote）；`JobsService.cancel` 增加 `{admin}`，Jobs/Rewards 模块导出服务。
  - 验证方式：`admin-ops.int-spec.ts`。
  - 完成证据：CR 第 1～3 轮及 R3-S01 定点复验通过（2026-12-22，见 task.md CR 记录）；最终验证：`pnpm typecheck` 17/17、`pnpm lint` 通过、`pnpm test` 全部通过（API 375/375、worker 139/139）、`pnpm test:e2e` 50/50。 专项：`admin-ops.int-spec.ts` 8/8、web `acceptance-panel.spec.tsx` 17/17；API 全量 368/368。
- [x] DES-005 管理端页面（关联全部，第二批）
  - 实现方案：`/admin` 布局按角色显示菜单：用户、开发者审核、Agent 审核、执行查询、未知结果、健康、积分、人工处理、举报、告警、审计；所有写操作弹窗必填理由。17 管理员卡片补跳转。
  - 涉及文件：`apps/web/src/pages/admin/*`（新增）。
  - 验证方式：`e2e/admin.spec.ts`（审核通过开发者与 Agent、核对未知结果、积分调整）。
  - 完成证据：`pnpm typecheck` 17/17、`pnpm lint` 通过；`pnpm test` 全部通过（API 379/379、worker 141/141、web 100/100、其余包全过）；`pnpm test:e2e` 52/52（含 `e2e/admin.spec.ts` 2 例）；Codex 第二批第 4 轮定点复验通过（2026-12-23）；第二批各轮 CR 记录见 task.md。

## 跨目录影响

- 06 / 07：审核与处置接口的理由校验收紧（见 DES-001），相关测试与 E2E 同步更新；07 审核详情新增差异与最近测试结果字段（只增）。
- 06：撤销开发者身份时暂停其已发布 Agent（原设计误以为 06 已实现）。
- 13 / 15 / 16：新增 `settleUnknownRun`，节点成功/失败公共路径在 Run 为 UNKNOWN_OUTCOME 时收尾；不改变其他状态下的行为。15 `workflow-run.int-spec.ts` R2-I02 改为用真实的结果不明分支构造（原用例直接改 Run 状态，与新收尾规则不一致）。16 处理单视图新增 `handlerNote`。
- 14：产物入库闸门允许单服务任务在 UNKNOWN_OUTCOME（核对成功）时入库；因取消转入结果不明的 Run 成功写回时跳过产物入库（15 行为变化：此前只看 CANCEL_REQUESTED）。
- 13 恢复器：报告新增 `reconciles` 字段（补投的核对数）；判定失败（RECONCILED_FAILED）的占用与 UNKNOWN 一样保留到安全过期（CR S-03）。
- 15（第 2 轮 R2-S01）：编排器因失败/超时停止而转结果不明时 Run 错误码改为 `WORKFLOW_OUTCOME_UNKNOWN`（原为 `CANCEL_OUTCOME_UNKNOWN`，与用户取消混淆）。
- 14（第 2 轮 R2-S03）：取消或因取消结果不明时，入库中的节点立即按取消关闭（`RESULT_AFTER_CANCEL`），不等其他分支。
- 07（第 2 轮 R2-I01）：审核发布、解除禁用与 06 撤销统一锁顺序“开发者申请行 → Agent”。
- 13 / 15（CR S-01、S-02）：取消来源以 `cancel_requested_at` 识别；已请求取消或因取消结果不明时收到的成功结果只作记录，节点记 CANCELLED（`RESULT_AFTER_CANCEL`），不计入部分交付、结算与奖励（此前 15 在 CANCEL_REQUESTED 下把节点写成 SUCCEEDED）。
- 03（CR S-04）：管理员调整业务键不得使用系统流水前缀；冲正重放校验已有流水确为对应冲正。
- 02（CR I-02）：RolesGuard 对管理接口的越权请求写审计。
- 07（CR I-05）：发布审核复核开发者身份；解除禁用时开发者失效则恢复为暂停。
- 17：管理员卡片跳转到 18 页面（第二批）：可用率、失败调用、结果不明、积分一致性告警四张卡片可跳转；活动执行不跳转（跨多个状态，管理后台没有对应筛选）。
- 18 接口（第二批，只增）：`GET /admin/invocations` 增加 `from`/`to`，按调用创建时间筛选（与 10 平台结果计数同一时间口径）。
- 14 E2E 桩服务（第二批）：新增 `drop` 应答（收到请求后断开连接），用于构造真实的结果不明调用。
- 10（第二批 CR I-01）：新增 `platformOutcomeInvocationIds`，与 `platformOutcomeCounts` 共用同一派生 SQL，供管理后台按工作台口径列出失败/结果不明调用。
- 18 接口（第二批 CR，只增）：`GET /admin/invocations` 增加 `outcome=failed|unknown`（与 `status` 互斥）；`GET /admin/alerts` 增加 `until`（只作用于有时间窗的类别）。
- 07（第二批 CR I-03）：审核详情 `reviewExtras` 增加 `developer`（名称、状态）与 `ownership`（主机、归属状态）。
- 18 接口（第二批第 2 轮，只增）：`GET /admin/invocations` 增加 `id`（与 `outcome` 互斥），供页面跟踪异步核对生效。
- 14（第二批回归）：事件流心跳在会话关联用户缺失时按会话失效关闭，心跳定时器捕获异常。

## 待确认项

1. 敏感操作双人审核：沿用需求假设，P0 单人 + 理由 + 审计，双人审核随 26 评估。
2. 核对证据形式：已确认（见“用户确认的口径”第 1 条）。
