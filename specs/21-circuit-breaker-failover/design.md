# 21 熔断与受控故障切换（P1） — 设计

## 技术背景

> 技术背景见根目录 `AGENTS.md`，以 PRD 与现有代码为准。

- 治理：10 的健康评估、调用结果上报与指标（来源：10 设计）。
- 匹配与报价：12 `MatchingService`、11 报价与冻结扩展（来源：12/11 设计）。
- 编排：13 dispatch 终态处理、15 DAG 编排器（来源：13/15 设计）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。

## 设计项

- [x] DES-001 熔断器（关联 REQ-001）
  - 实现方案：`packages/service-governance/src/breaker/`：按 D-08 改为数据库实现（`agent_call_outcomes` / `agent_breakers` / `agent_breaker_events`），不用 Redis；12 硬过滤排除熔断开启的 Agent；半开探测以条件更新认领。
  - 涉及文件：`packages/service-governance/src/breaker/*`（新增）、12 matching（修改）、schema。
  - 接口与数据变化：新增 `agent_call_outcomes`、`agent_breakers`、`agent_breaker_events` 表；开发者监控视图新增熔断状态。
  - 验证方式：`breaker.spec.ts`、`breaker.int-spec.ts`。
  - 完成证据：breaker.spec / breaker.int-spec 通过（service-governance 30/30），failover.int-spec “S-05”“M-01”通过；Codex 第 2 轮通过（2026-12-26）。
- [x] DES-002 故障切换与确认（关联 REQ-002、REQ-003）
  - 实现方案：按 D-10 两段式：Worker `execution/failover.ts`（判定与切换任务）+ database `repositories/failover.ts`（applySwitch / 确认请求 / 确认与拒绝）；确认接口补冻结（11）与外发确认（13 DataConsent 追加）后恢复编排；状态机增加 WAITING_CONFIRMATION。
  - 涉及文件：`apps/worker/src/execution/failover.ts`、`packages/database/src/repositories/failover.ts`、`apps/api/src/jobs/switch-requests.service.ts`、`apps/web/src/features/runs/SwitchRequests.tsx`（新增）、13 状态机（修改）。
  - 接口与数据变化：`switch_requests` 表与 3 个接口。
  - 验证方式：`failover.int-spec.ts`、`e2e/failover.spec.ts`。
  - 完成证据：failover.int-spec 18/18、switch-requests.int-spec 3/3、`pnpm test` 全部通过、`pnpm test:e2e` 53 passed；Codex 第 2 轮通过（2026-12-26）。

## 开发前核对与决定（2026-12-26）

用户确认：自动切换需下单时授权；指定服务任务只给确认请求；阈值先用假设值、集中为常量；积分按“失败不收费、结果不明不切换、更贵先确认再补冻结”。

- **D-01 切换授权**：下单确认新增可选项 `allowAutoSwitch`（默认不勾选，记在 DataConsent 上）。勾选即同意“原服务失败时，切换到价格不高于原报价项、数据政策不比原服务更宽松的兼容服务，并把同样的字段与附件发给它”。未勾选、指定服务任务（mode=AGENT）或超出范围时一律生成切换确认请求。确认时把新接收方追加到 DataConsent.recipients（模板按 nodeId + agentId 查找）。
- **D-02 适用范围**：自动匹配（AUTO）与模板节点按 D-01 规则切换；指定服务任务只生成确认请求。每个节点最多切换 2 次（含确认后的切换）。
- **D-03 可切换的失败**：只在 `failNode`（确定未交付：调用 FAILED、发送前失败、产物被拒）时考虑切换；结果不明（UNKNOWN）、已请求取消、模板失败中、超过总期限、用户原因（INPUT_INVALID、AGENT_INPUT_REJECTED、CONSENT_REQUIRED、MAPPING_UNRESOLVED 等）不切换。18 核对判定未交付走原失败流程，不切换。
- **D-04 数据结构（不破坏 13 的一对一关系）**：NodeRun 仍是逻辑节点，切换时“改绑”：
  - 原调用 `node_run_id` 置空、写入 `replaced_node_run_id`（调用历史保留可查，NodeRun ↔ 当前调用仍是一对一）；
  - 新增报价项修订（`quote_items.revision`，唯一键 (quote_id, subtask_key, revision)）记录新服务与价格版本；
  - 新增分配（`task_assignments.attempt`，唯一键 (run_id, subtask_id, attempt)），原分配状态 REPLACED；
  - NodeRun 指向新分配，回到 READY 重新派发；模板节点同步更新冻结定义中的服务与版本。
  - 结算（16）沿用“NodeRun → 当前分配 → 报价项”，自动按新价格；有修订项时平台费按报价时的费率规则重算。
- **D-05 状态**：只新增 NodeRun 状态 `WAITING_CONFIRMATION`（Run 保持 QUEUED/RUNNING 不变，模板其他分支照常执行）与分配状态 `REPLACED`。编排器把 WAITING_CONFIRMATION 视为进行中。取消 Run 时等待确认的节点随其他节点取消，待确认请求作废。
- **D-06 切换确认请求**：`switch_requests` 记录原服务、新服务、价格版本、价差、需补冻结、数据接收方与数据政策变化，状态 PENDING / CONFIRMED / REJECTED / EXPIRED / CANCELLED，24 小时（不超过模板总期限）未处理按拒绝收尾。确认时重新校验新服务可执行、熔断未开启、价格版本，按“全部项按当前价格交付时的结算额 − 冻结额”补冻结（可用积分不足沿用平台统一的 402 INSUFFICIENT_CREDITS，请求保持待确认；CR21 M-04 定为与其他积分接口一致）；拒绝或过期按原失败流程收尾（释放冻结 / 交给编排器）。确认与拒绝以 Run 行锁 + 请求状态条件更新保证幂等。
- **D-07 候选**：12 匹配核心从 API 移到 `@agent-studio/service-governance`（`matchAgents(db, req)`），API 的 MatchingService 只做包装，Worker 故障切换复用同一规则；新增过滤原因 CIRCUIT_OPEN 与排除列表（本节点用过的服务）。范围判定：价格 ≤ 原报价项服务费、数据政策等级不更宽松、输入兼容（匹配已校验）、模板节点的下游映射引用的输出字段在新能力输出 Schema 中存在。
- **D-08 熔断器（数据库实现，不用 Redis）**：
  - 调用结果写入 `agent_call_outcomes`（与调用终态同事务，计入 / 不计入由错误码决定），同事务投递 `agent-breaker` 评估任务；
  - 计入的失败：UNKNOWN、AGENT_UNREACHABLE、AGENT_AUTH_FAILED、AGENT_ENDPOINT_GONE、AGENT_UNAVAILABLE、AGENT_SERVER_ERROR、AGENT_TIMEOUT、AGENT_NETWORK_ERROR、AGENT_PROTOCOL_ERROR、AGENT_OUTPUT_INVALID；不计入：输入/请求被拒（400/422）、限流 429、服务方声明的任务失败与取消、平台侧原因（凭据不可用、出站拦截、授权、熔断本身）；
  - `agent_breakers` 每个 Agent 一行（CLOSED / OPEN / HALF_OPEN、冷却截止、当前冷却时长、探测调用），`agent_breaker_events` 记录每次状态变化的原因与指标快照；
  - 冷却到期由恢复器做一次健康探测：成功 → HALF_OPEN，失败 → OPEN 冷却翻倍；HALF_OPEN 只允许 1 个真实调用（派发时以条件更新认领探测资格），其结果决定 CLOSED 或 OPEN（冷却翻倍，上限 30 分钟）；
  - 匹配排除 OPEN 与已有探测调用的 HALF_OPEN；派发时熔断开启 → 发送前失败 `AGENT_CIRCUIT_OPEN`（确定未执行，可触发切换）。
- **D-09 阈值常量**：集中在 contracts `BREAKER_LIMITS` / `FAILOVER_LIMITS`，26 再接管理界面。

## 开发中补充决定（2026-12-26）

- **D-10 两段式切换（匹配不在 Run 行锁事务内）**：
  - 第一段在失败收尾事务内（持 Run 行锁）由 `deferOrFailNode` 做廉价判定：Run 进行中、错误码可切换、模板不在失败中、`switchCount < 2`，并用一条 SQL 确认“同能力、已发布、对下单人可见、本节点未用过、熔断未开启”的候选存在；
  - 满足则节点保持未结束（调用记 FAILED），同事务投递 outbox `node-failover`（去重键 `failover:${invocationId}`）；不满足按原流程 `failNode`，因此没有候选时行为与 13/15 完全一致；
  - 第二段 `handleFailover` 在事务外调用 `matchAgents` 选候选，再锁 Run 复核，三选一：自动 `applySwitch` / 生成切换确认请求 / `failNode`。丢失的 `node-failover` 由恢复器补投。
- **D-11 接入范围**：只接 `completeFailure`（非取消分支）与 `failBeforeSend` 的 FAILED 分支；产物被拒（ARTIFACT_REJECTED）属于已交付后的判定，不切换（修正 D-03 的“产物被拒”）。编排器与 `settleWorkflowBranches` 遇到“调用 FAILED 且节点未进入 WAITING_CONFIRMATION”的节点跳过，交给切换任务收尾。
- **D-12 结算与冻结**：冻结额等于用户预算而非报价总额，需补冻结 = max(0, 本节点按新价格替换后的服务费合计 + 按报价费率版本计算的平台费 − 冻结额)；任一报价项 revision > 0 时结算重新计算平台费，按实际交付的报价项计费。
- **D-13 页面**：报价视图新增 `mode`（agent / auto / template），指定服务任务不显示“允许自动切换”；运行详情与任务详情显示待确认卡片与“更换服务记录”；开发者监控页新增熔断状态卡片（状态、原因、冷却截止、最近事件）。

## 第 1 轮 CR 后补充决定（2026-12-26）

- **D-14 切换范围以原报价项为准**：价格与数据政策都和用户下单时确认的原报价项（修订 0）比较，多次切换后不以中间服务为准。
- **D-15 补冻结额实时计算**：待确认请求的需补冻结额在查询时按当前价格与冻结重新计算（同一 Run 多个节点等待确认时会互相影响）；确认必须提交页面看到的金额，不一致返回 409；已确认请求记录实际补冻结额。
- **D-16 熔断结果单一入口**：调用转为 SUCCEEDED / FAILED / UNKNOWN 时由 `runs.transition` 在同一事务内记入 `agent_call_outcomes`（批量失败路径单独记录）；评估发现探测调用已终态却无记录时按终态补记。连续失败按最近恢复以来最长的连续失败段判断（评估异步，不能只看最新一段）。
- **D-17 异步任务失败可切换**：Run 处于 WAITING_EXTERNAL 时确定失败可以切换，投递切换任务的同时 Run 转回 RUNNING（新增转移 WAITING_EXTERNAL → RUNNING）。
- **D-18 重做按当前分配**：重做只复制节点当前生效的分配，冻结额 = 当前报价项合计 + 报价费率平台费（没有切换时等于原报价合计）。

## 待确认项

1. 见 requirements.md 待确认项。
