# 15 跨服务固定工作流模板 — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) §4.3（营销素材案例）、FR-11（P0 固定串行/并行汇聚模板、只读运行图、执行定义冻结、权威编排器、检查点恢复）、FR-09（workflow-control 队列）、§6（/workflows）、§7.1（P0 DAG 状态机）、§10（workflows/workflow_versions、node_runs）、§11.4（工作流 JSON、白名单映射）、AT-20、AT-21。

## 目标

用内置的固定串行与并行汇聚模板组织多个独立外部 Agent 协作：依赖满足才运行、并行节点并发、汇聚等待全部必需输入；报价覆盖全部节点；运行图只读并由真实事件驱动；恢复不重复已成功节点。

## 用户

任务发布者（选择模板发布任务、查看运行图）；系统（DAG 编排器）。

## 范围

- 工作流定义（PRD §11.4）与版本化存储、结构校验器（P1 编辑器复用）。
- P0 节点：Start、Agent（能力节点）、Parallel/Merge、End；白名单字段路径映射。
- 内置模板：文案 → 图片（两节点串行，PRD §14.1 演示）；营销素材（N1 调研 ∥ N2 竞品 → N3 文案 → N4 图片 → N5 检查汇总，PRD §4.3）。
- 模板任务报价：每个 Agent 节点一个报价项（指定服务或按能力匹配），平台费按总服务费计算。
- DAG 状态机编排器与 `workflow-control` 队列；检查点与恢复。
- 工作流中心 `/workflows`（模板列表与只读预览）与只读运行图。

## 非目标

- React Flow 编辑器、自定义工作流、条件/工具/人工审核节点、有限循环（P1，见 [24](../24-workflow-editor/requirements.md)、[25](../25-evaluation-disputes/requirements.md)）。
- 动态规划（P1，见 [23](../23-planner-dynamic-matching/requirements.md)）。

## 需求

### REQ-001 定义与校验

- REQ-001.01 定义：`{schemaVersion:1, name, nodes[{id, type, position, data}], edges[{id, source, target}]}`；Agent 节点 data：`capabilityId`、可选固定 `agentId`/`agentVersion`、`required`（默认 true）、`inputMapping`（键 → `job.input.<字段>` | `nodes.<id>.output.text` | `nodes.<id>.output.json.<字段>` | `nodes.<id>.artifacts` | `{literal}`）、`timeoutSeconds?`。映射只用白名单路径，不 eval（PRD §11.4）。
- REQ-001.02 结构校验：唯一 Start、可达 End、无悬空边、ID 唯一、无环、Parallel 出边 ≥ 2、Merge 入边 ≥ 2、映射只引用上游节点、节点数 ≤ 20；返回全部错误（节点/边 ID + 错误码）。
- 验收条件：PRD §11.4 示例通过；含 `${}`、函数调用、未知前缀、引用下游的映射被拒绝；每条结构规则有反例测试。

### REQ-002 版本与模板

- REQ-002.01 存储：`workflows`（owner、名称、是否内置）与不可变 `workflow_versions`（版本号、graph_json）；被 Run 引用的版本不可修改或删除。
- REQ-002.02 内置模板（种子）：上述两个模板；能力使用 07 的能力字典。
- REQ-002.03 查询：`GET /api/v1/workflows`（P0 只返回内置模板）、`GET /api/v1/workflows/:id`（图、节点能力、各节点当前可匹配候选数与参考报价区间）。
- 验收条件：种子执行两次数量不变；两个模板通过结构校验。

### REQ-003 模板任务的报价与受理

- 业务规则：13 报价扩展 `mode:"template"`、`workflowId`、`workflowVersion?`：为每个 Agent 节点生成报价项（固定服务直接报价；否则调用 12 匹配取第一名）；总报价 = 服务费之和 + 平台费；数据接收方按节点列出，并说明各节点会收到哪些上游输出；受理事务冻结 Run 的执行定义：工作流版本、每个节点的 Agent 版本、价格、Schema、映射、超时（PRD FR-11）；投递 `workflow-control`。其余规则沿用 13。
- 验收条件：营销模板报价 = 各节点报价之和 + 平台费（与 PRD §4.3 示例口径一致）；修改工作流后已启动 Run 仍使用原版本（AT-21）。

### REQ-004 DAG 编排

- REQ-004.01 推进：编排器（`workflow-control` Worker）是唯一状态推进者：节点全部必需上游成功 → READY → 投递 13 的 agent-dispatch；节点终态事件回到编排器再计算下一批 READY；Parallel 分支并发；Merge 等待全部必需入边；End 汇总最终输出与产物。
- REQ-004.02 输入：下游节点按映射获得上游的结构化输出或产物引用，只传映射声明的数据，不把全部上游上下文发给每个 Agent（PRD FR-11）；映射目标缺失 → 节点 FAILED `MAPPING_UNRESOLVED`。
- REQ-004.03 失败：必需节点失败阻断下游（标记 SKIPPED），进行中的其他分支停止派发新调用并按 13 取消规则处理；可选节点失败时下游使用声明的默认值；Run FAILED 时事件包含失败节点与原因；已交付节点的费用按 FR-14 规则（见 16）。
- REQ-004.04 检查点：节点终态与输出引用持久化即检查点；Worker 恢复时不重复已成功节点，只重新推进未完成节点（未知结果节点按 13 核对规则）。
- REQ-004.05 限制：整次 Run 总期限 = min(关键路径超时之和, `WORKFLOW_MAX_TIMEOUT_MS` 默认 30 分钟)。
- 验收条件：串行节点开始时间严格递增；并行两分支执行时间段重叠，汇聚节点晚于两者完成；必需节点失败时下游 SKIPPED；在第 2 个节点执行中重启 Worker，第 1 个节点不再调用外部服务（AT-20、AT-21）。

### REQ-005 页面

- REQ-005.01 `/workflows`：模板卡片（名称、说明、节点与能力、参考报价区间）、只读流程预览、“使用此模板发布任务”跳转 `/jobs/new?workflowId=`。
- REQ-005.02 只读运行图：任务详情中展示流程图，节点颜色与状态文字由事件驱动（等待、就绪、运行中、等待外部结果、成功、失败、跳过、已取消、状态不明），点击节点显示所选服务、调用摘要、输出与产物；可缩放、适应视口、不可编辑；刷新后恢复。
- 验收条件：E2E（05 示例服务 mock）：使用“文案 → 图片”模板发布任务，运行图依次显示运行中与成功；刷新恢复运行图状态。

## 待确认项

1. 并行分支失败策略：假设必需节点失败时其他分支停止派发新调用，已在进行的调用继续核对到终态。
2. 只读运行图组件：假设使用 React Flow 的只读模式（与 P1 编辑器同库），属于 PRD §7.1 技术选型。
3. 模板节点数上限 20 与总期限 30 分钟为假设值。
