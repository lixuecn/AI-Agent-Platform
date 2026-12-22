# 15 跨服务固定工作流模板 — 设计

## 技术背景

- 编排：P0 DAG 状态机；BullMQ 负责排队与调用生命周期（来源：PRD §7.1、§7.4、FR-11）。
- 包：实现放在已有的 `packages/workflow-engine`（AGENTS.md 目录表已登记该包为“工作流引擎”），**不改名**为 `packages/orchestration`（待确认 1 的结论：沿用 AGENTS.md，避免改动目录约定）。
- 复用：13 的状态机（`runs.lockRun`、条件转换 `runs.transition`、事件 `appendRunEvent`、Outbox `dedupKey`）、dispatch Worker、报价与受理；12 匹配；11 报价计算；14 实时事件与产物入库。
- 前端：`@xyflow/react`（React Flow，只读模式）。
- 测试命令：`pnpm test`、`pnpm test:e2e`、`pnpm test:provider`（来源：根 `package.json`）。

## 设计项

- [x] DES-001 定义 Schema 与校验器（关联 REQ-001）
  - 实现方案：`packages/contracts/src/workflow.ts`（Zod）定义节点联合类型、映射路径白名单 `MAPPING_PATH_RE` 与 `parseMappingPath`、限制 `WORKFLOW_LIMITS`（节点 ≤ 20、映射键 ≤ 20、常量 ≤ 4 KB）、两个内置模板；`packages/workflow-engine/src/validate.ts` 的 `validateWorkflow` 一次返回全部错误（Schema、ID、Start/End、悬空/重复边、Parallel/Merge 扇出扇入、Kahn 判环、不可达与走不到 End、映射非法或引用非上游 Agent 节点、无 Agent 节点）。
  - 映射口径：`job.input.<f>(.<f>)*`、`nodes.<id>.output.text`、`nodes.<id>.output.json.<f>…`（协议输出只有 `text`/`artifacts`，`json` 表示把上游文本按 JSON 解析后取字段）、`nodes.<id>.artifacts`、`{literal}`，以及 `{path, default}`（上游为可选节点且未成功时取默认值，对应 REQ-004.03）。只读自有属性，不 eval。
  - PRD §11.4 示例按本平台契约调整后通过：补 `capabilityId`，`agentId` 用 UUID。
  - 涉及文件：`packages/contracts/src/workflow.ts`、`packages/workflow-engine/src/{validate,engine,mapping}.ts`。
  - 验证方式：`packages/workflow-engine/test/workflow-validate.spec.ts`。
  - 完成证据：2026-12-21 `packages/workflow-engine/test/workflow-validate.spec.ts` 9 passed（含 NO_REQUIRED_AGENT 反例）；`pnpm typecheck`/`pnpm lint` 17/17；Codex CR 第 6 轮通过。
- [x] DES-002 存储、模板种子与查询（关联 REQ-002）
  - 实现方案：迁移 `20261224080000_workflows` 新增 `workflows`（key 唯一、owner 可空、builtin）与 `workflow_versions`（`(workflow_id, version)` 唯一，触发器禁止 UPDATE）；被 Run/报价引用的版本外键 Restrict 不可删除。`workflows.seedWorkflowTemplates` 按 key 幂等，定义变化（键序无关比较）时新增版本；`prisma/seed.ts` 调用。`GET /workflows`（公开，P0 只返回内置）与 `GET /workflows/:id`（节点能力、候选数与参考服务费区间来自 12 匹配/固定服务价格，总区间含平台费）。
  - 涉及文件：schema、迁移、`packages/database/src/repositories/workflows.ts`、`prisma/seed.ts`、`apps/api/src/workflows/*`。
  - 接口与数据变化：`GET /api/v1/workflows`、`GET /api/v1/workflows/:id`。
  - 验证方式：`apps/api/test/jobs-template.int-spec.ts`（“15 REQ-002”组：种子两次数量不变、版本不可修改、列表与详情）。
  - 完成证据：2026-12-21 `apps/api/test/jobs-template.int-spec.ts` 9 passed（15 REQ-002 组、CR I-04 候选统计组）；api 全量 287 passed；Codex CR 第 6 轮通过。
- [x] DES-003 模板报价与受理（关联 REQ-003）
  - 实现方案：报价请求增加 `mode:"template"`、`workflowId`、`workflowVersion?`。`template-quote.ts` 的 `planTemplate` 逐 Agent 节点选服（固定服务须可执行且具备该能力；否则 12 匹配第一名；无候选 422 `NO_MATCHING_AGENT`，路径 `nodes.<id>`），只依赖任务输入的节点在报价时按输入 Schema 校验；`templateRecipients` 按节点列出数据接收方（字段、附件仅给 `attachments:true` 的节点、会收到的上游输出）。报价保存 `quotes.workflow_version_id`（迁移 `20261224081000_quote_workflow`）。受理：Run 冻结 `workflow_version_id` 与 `deadline_at`；每个 Agent 节点建 Subtask/Assignment 与 PENDING NodeRun，`definition` 冻结服务版本、价格版本、映射、必需、附件、超时与依赖（触发器保证写入后不可改）；投递 `workflow-control`（`wf:<runId>:start`）。重新执行沿用上次 Run 的工作流版本重新报价。
  - CR 第 1 轮修复：只依赖任务输入的节点把解析出的输入传给 12 匹配做输入兼容过滤（I-02）；模板详情的候选数与参考价格区间用匹配扫描的全量统计（`MatchResult.byCapability[].total / serviceRange`），固定服务复用能力校验，扫描不完整时标示（I-04）。
  - 涉及文件：`apps/api/src/jobs/template-quote.ts`（新增）、`jobs.service.ts`、`jobs-query.service.ts`（Run 快照返回 `workflow`：冻结定义、最终输出节点、总期限）。
  - 验证方式：`apps/api/test/jobs-template.int-spec.ts`（“15 REQ-003”组，含 AT-21）。
  - 完成证据：2026-12-21 `apps/api/test/jobs-template.int-spec.ts`（15 REQ-003 组：报价、受理、总期限冻结、CR I-02）通过；`apps/api/test/delivery.int-spec.ts` 14 passed（S-03 产物签名读取）；Codex CR 第 6 轮通过。
- [x] DES-004 DAG 编排器（关联 REQ-004）
  - 实现方案：纯函数 `compileWorkflow`（结构节点折叠为依赖，只有 Agent 节点有 NodeRun）、`nextStep`（READY / SKIPPED / CANCELLED / 失败中 / 完成，迭代到不动点）、`workflowDeadlineMs`、`resolveInput`。`apps/worker/src/execution/orchestrator.ts` 的 `advanceWorkflow` 在 Run 行锁内推进：READY 节点按映射解析输入并冻结在 `node_runs.input`（重试发送同一请求体），产物引用单独存 `input_artifacts`（不会把用户数据当成产物引用），校验服务输入 Schema（失败 `MAPPING_UNRESOLVED` / `INPUT_INVALID`），投递 `dispatch:<nodeRunId>`。派发时把产物引用换成 `artifacts/:id/agent-content` 短期签名地址（密钥派生 `artifact-read-url:v1`，只给 CLEAN 产物）。`workflow-control` Worker（`WORKFLOW_CONTROL_CONCURRENCY`，默认 2）消费推进任务。
  - 唯一推进者：模板 Run 的节点终态（`runs.afterNodeSucceeded` / `runs.failNode`）只投递推进（`wf:<runId>:node:…`），由编排器计算下一批或收尾。**偏离待确认 2**：单节点（13）Run 不经编排器，保持原有直接路径（无多余队列跳转，13/14 行为不变）。
  - 状态口径：模板 Run 执行中保持 RUNNING，不随单个节点切换 WAITING_EXTERNAL / RETRY_WAIT（节点状态表达）；必需节点失败或总期限到时在 Run 上写 `errorCode`（失败中标记），之后不再发起新调用与技术重试。
  - 失败语义：必需节点失败 → 下游 SKIPPED、无关的待执行节点 CANCELLED；READY 或未发出/确定未执行的等待重试调用取消；**可能已执行**的等待重试调用转为结果不明、Run UNKNOWN_OUTCOME（13 规则：可能已执行优先于失败释放）；已发出的调用等其终态；全部终态后 Run FAILED，事件含失败节点与原因。可选节点失败不阻断下游。13 `markUncertain` 语义不变（整次 Run 结果不明）。Run 失败释放全部冻结；已交付节点的部分结算属于 16 REQ-002。
  - 总期限：min(关键路径节点超时之和, `WORKFLOW_MAX_TIMEOUT_MS` 默认 30 分钟)，存 `runs.deadline_at`；到期由编排器以 `WORKFLOW_TIMEOUT` 中止。
  - 恢复：节点终态与输出即检查点，重复投递或 Worker 重启后重新计算，已成功节点不会再派发；恢复器补投丢失的推进（模板 Run 长时间无变化且无进行中节点，或总期限已到；最近有 `wf:` 任务时不补投）；恢复器重放幂等调用时模板 Run 不切换 RETRY_WAIT。
  - CR 第 1 轮修复：必需节点失败的失败中标记与节点失败同事务写入（`runs.failNode`），派发认领 SENT 与恢复器重放在 Run 行锁内检查标记与总期限，失败中不再发出调用、可能已执行的转结果不明（B-01）；编排器两阶段读取转存文本，锁内发现未读取的已成功输出则退出重读（B-02）；派发前与认领时检查总期限，调用期限与网关超时不超过总期限，`deadline_at` 由触发器冻结（迁移 `20261224082000_run_deadline_frozen`；B-03、S-02）；输入校验包含产物字段（编排器用占位地址，派发按完整签名输入再校验；I-01）；产物处理中的节点视为在途，不被失败收尾取消（I-03）；取消期间节点失败补 `node.failed` 事件（I-05）。
  - CR 第 2 轮修复：认领 SENT 时持久化的调用期限截断到总期限，调用网关前按毫秒重算剩余预算（声明超时取整秒、中止信号按毫秒），期限已到则不发请求、按确定未执行失败（R2-B01）；恢复器补投“失败中但仍有待停止节点”的 Run 的推进，停止推进去重键按分钟分桶（R2-B02）；编排器预校验用与实际相同结构的签名地址（R2-I01）；模板 Run 因其他分支结果不明进入 UNKNOWN_OUTCOME 时，已成功调用的产物继续入库、Run 保持结果不明与冻结（R2-I02）；定义校验要求至少一个必需节点（`NO_REQUIRED_AGENT`），编排器防御性地让未发出任何调用的“成功”Run 失败收尾（R2-I03）。
  - CR 第 3 轮修复：事务外读取转存文本只在 Run 仍在推进、未失败中、未过总期限时进行，且只读待执行节点映射实际引用的上游；读取失败记日志不抛出，编排器只对即将就绪节点检查所需文本是否缺失（缺失则重读，最终交给队列重试），失败/超时收尾不再依赖对象存储（R3-B01）；失败中遍历全部节点，每个可能已执行的等待重试调用都转 UNKNOWN 并各记 `invocation.uncertain`，其余安全取消，最后统一转 Run 结果不明（R3-I01）；派发创建调用记录的事务在 Run 行锁内复核节点仍为 READY/RUNNING、模板任务未失败中，否则不创建调用记录（失败中则投递停止推进）（R3-I02）；测试收紧：声明超时断言去掉 1 秒余量、补“此前可能已执行 + 预算耗尽”不发请求并保持结果不明，停止推进同分钟去重/跨分钟重投、取消与终态事件各一次、事件序号连续（R3-S01、R3-S02）。
  - CR 第 4 轮修复：就绪节点所需转存文本不在快照中时不再立即返回 reload，而是跳过该节点、继续本次推进直到不动点（必需节点映射/输入校验失败后立即停止处理本批其余节点，下一轮在同一事务内写失败中标记并停止已就绪节点），事务结束时只有未进入失败中、未超时且仍有 PENDING 节点等待文本时才返回 reload，由外层提交后重读——不再出现“部分推进已提交而失败中标记未写”的窗口（R4-B01）；预读与重读检查只看映射中的 `output.text` / `output.json` 来源（`textSources`，基于 `parseMappingPath`），只引用 `artifacts` 的上游不读取对象存储（R4-I01）；R3-B01 测试改为计数的存储替身并断言失败/超时收尾读取次数为 0（R4-S01）。
  - CR 第 5 轮修复（整体审查）：模板 Run 从任何入口进入结果不明（派发/恢复器 `markUncertain`、取消、编排器）时，`runs.markUnknown` 在同一事务内收口其他分支——可能已执行的等待重试调用转 UNKNOWN 并各记事件，进行中的调用不动，其余就绪/等待节点停止（失败节点下游 SKIPPED，其余 CANCELLED），编排器失败中分支改为直接调用它（R5-I01）；`nextStep` 的失败根因优先取真正 FAILED 的必需节点（R5-I02）；阻断沿依赖传播：必需依赖 FAILED 或任一依赖 SKIPPED（含经过可选节点）→ SKIPPED，被停止派发取消的依赖不算阻断（R5-I04）；可选上游未成功且映射未声明默认值 → `MAPPING_UNRESOLVED`（R5-I03）。
  - 涉及文件：`packages/workflow-engine/src/{engine,mapping}.ts`、`apps/worker/src/execution/{orchestrator,dispatch,finalize,artifacts,recovery}.ts`、`apps/worker/src/queues/execution.ts`、`apps/worker/src/outbox/dispatcher.ts`、`packages/database/src/repositories/runs.ts`、`apps/api/src/delivery/*`（产物签名读取）。
  - 验证方式：`packages/workflow-engine/test/dag-engine.spec.ts`、`apps/worker/test/workflow-run.int-spec.ts`（串行、并行重叠、必需失败、可选默认值、映射失败、输入校验、总期限、重启不重复、推进丢失补投、产物引用签名）。
  - 完成证据：2026-12-21 `packages/workflow-engine/test/dag-engine.spec.ts` 11 passed（共 20）、`apps/worker/test/workflow-run.int-spec.ts` 35 passed（worker 全量 110 passed），CR 第 1–5 轮每项回归均验证去掉修复后失败；Codex CR 第 6 轮通过（第 5 轮 4 项重要确认修复，0 阻断 0 重要）。
- [x] DES-005 工作流中心与只读运行图（关联 REQ-005）
  - 实现方案：`/workflows`（模板卡片：名称、说明、节点数、能力；选中后只读预览、节点表含候选数与参考服务费、参考总报价；“使用此模板发布任务”跳转 `/jobs/new?workflowId=`）。发布页增加“工作流模板”方式；报价确认按节点列出服务、数据接收方与上游输出。`WorkflowGraph`（`@xyflow/react`，不可拖动/连线/选择，可缩放与适应视口）按节点状态着色（等待、就绪/执行中、成功、失败、跳过/取消虚线、状态不明、产物处理中）；任务详情与 `/runs/:id` 的运行图由 14 `useLiveRun` 快照驱动（事件到达即刷新快照，刷新页面后由快照恢复），点击节点显示所选服务、结果、调用摘要与错误。
  - 涉及文件：`apps/web/src/features/workflows/*`、`apps/web/src/pages/workflows/Workflows.tsx`、`apps/web/src/pages/jobs/NewJob.tsx`、`apps/web/src/features/jobs/QuoteConfirm.tsx`、`apps/web/src/features/runs/LiveRunPanel.tsx`、`navigation.ts`、`router.tsx`。
  - 验证方式：`apps/web/e2e/workflow-template.spec.ts`（使用 14 的 E2E 桩服务代替 05 示例服务：需要可控延迟以观察“执行中”，且同一服务提供文案与图片能力）。
  - 完成证据：2026-12-21 `apps/web/e2e/workflow-template.spec.ts` 通过（`pnpm test:e2e` 47 passed）、`apps/web/test/navigation.spec.ts`（web 48 passed）；Codex CR 第 6 轮通过。

## 待确认项

1. ~~`packages/workflow-engine` 改名为 `packages/orchestration`~~：结论为沿用 AGENTS.md 中的 `packages/workflow-engine`。
2. ~~单节点 Run 也经编排器推进~~：结论为只有模板 Run 经编排器；单节点 Run 保持 13 的直接路径（见 DES-004）。
