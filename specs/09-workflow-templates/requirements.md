# 09 多 Agent 预置工作流 — 需求

来源：[PRD](../../docs/AI-Agent-Platform-PRD.md) §3（MVP 预置模板与只读流程视图）、§4.3（使用案例）、FR-08（P0 部分、执行引擎、校验规则）、§6（/workflows）、§8（workflows、workflow_versions、node_runs）、§9.3（工作流 JSON）、AT-09、AT-17。

## 目标

以内置串行与并行汇总模板实现多 Agent 协作：后端按节点依赖执行（独立节点并行、汇总等待依赖），前端只读展示流程与实时节点状态。

## 用户

普通用户（选择模板发布任务、查看运行图）；系统（工作流引擎）。

## 范围

- 工作流定义 schema（PRD §9.3）、版本化存储、结构校验器（P1 编辑器复用）。
- MVP 节点类型：Start、Agent、Parallel、Merge、End；受限字段路径输入映射。
- 内置模板：串行图片生成（3 个 Agent 节点）、并行多视角写作汇总。
- LangGraph.js 执行引擎：共享 State、上下游输出传递、并行、检查点恢复。
- 任务执行方式“预置工作流”、`workflow-jobs` 队列、节点运行记录与事件。
- 工作流中心 `/workflows`（模板列表与只读预览）、只读运行图。

## 非目标

- React Flow 可视化编辑器、用户自定义工作流、保存/发布/校验接口、Condition/Tool/Human Review 节点（P1，见 [15-workflow-editor](../15-workflow-editor/requirements.md)）。
- 评审反馈有限循环（P1，见 [16-quality-evaluation](../16-quality-evaluation/requirements.md)）。

## 需求

### REQ-001 工作流定义与校验

- REQ-001.01 定义：`{schemaVersion:1, name, nodes[{id, type, position, data}], edges[{id, source, target}]}`；Agent 节点 data：`agentId`、`version`、`inputMapping`（键 → `job.input.text` | `job.input.<字段>` | `nodes.<nodeId>.output.text` | `nodes.<nodeId>.output.json.<字段>` | `{literal: string ≤ 2000}`）、可选 `limits` 覆盖（不得超过 Agent 版本限制）。坐标只属于 UI，执行器不使用。映射不执行任意表达式。验收：PRD §9.3 示例通过 schema 校验；映射中出现 `${}`、函数调用或未知前缀被拒绝。
- REQ-001.02 结构校验：唯一 Start；至少一个可达 End；无悬空边（端点节点存在）；节点/边 ID 唯一；无环（普通 DAG）；Parallel 的出边 ≥ 2，Merge 的入边 ≥ 2；输入映射引用的节点必须是当前节点的上游；Agent 版本通过可运行判定（以发起用户身份）；预估预算（各 Agent 参考积分之和）不超过给定预算。返回全部错误（节点/边 ID + 错误码），而非第一个。验收：单元测试为每条规则构造反例并断言错误码；合法模板零错误。

### REQ-002 版本化与模板

- REQ-002.01 存储：`workflows`（owner、名称、状态、是否内置）与不可变 `workflow_versions`（版本号自增、graph_json）；`(workflow_id, version)` 唯一；已被 Run 引用的版本不可修改或删除。验收：直接修改版本 graph 被拒绝。
- REQ-002.02 内置模板（种子）：
  - 串行“图片生成流程”：Start → Prompt Agent → Image Agent → Reviewer Agent → End（对应 PRD §4.3，Reviewer 只输出检查意见，不循环）。
  - 并行“多视角写作汇总”：Start → Parallel → Writer（视角 A）、Writer（视角 B）→ Merge → Writer（汇总）→ End。
  - 验收：种子执行两次数量不变；两个模板均通过结构校验。
- REQ-002.03 查询：`GET /api/v1/workflows` 返回内置模板（P0）及本人工作流（P1 起）；`GET /api/v1/workflows/:id` 返回最新发布版本的图与节点 Agent 摘要、参考预算。验收：返回内置模板图。

### REQ-003 工作流任务

- 业务规则：创建任务支持 `mode: "workflow"`、`workflowId`、`workflowVersion?`；校验同 REQ-001.02；Run 固定工作流版本，每个 Agent 节点运行时固定版本快照（写入 node_runs）；整次 Run 一个积分冻结，各节点用量共同计入；投递 `workflow-jobs` 队列。其余规则（幂等、配额、取消、重试、恢复、结算）沿用 [07](../07-job-execution/requirements.md)。
- 验收条件：集成测试用工作流创建任务，Run 的 workflow_version_id 非空且 agent_version_id 为空；节点运行记录的 Agent 版本与图中版本一致；修改工作流（新版本）后已启动 Run 仍使用原版本（AT-17）。

### REQ-004 执行引擎

- REQ-004.01 依赖执行：节点在全部上游完成后执行；Parallel 后的独立分支并发执行；Merge 等待全部入边节点成功；End 汇总最终节点输出作为 Run 结果。验收：串行模板 3 个节点按顺序执行（开始时间严格递增且不重叠）；并行模板两个分支执行时间段重叠，汇总节点开始时间晚于两分支完成时间（AT-09）。
- REQ-004.02 输出传递：下游节点按输入映射获得上游输出；映射目标缺失时节点失败（`MAPPING_UNRESOLVED`）。验收：汇总节点输入包含两个分支的输出文本。
- REQ-004.03 失败处理：任一节点失败（不可重试或用尽）时：进行中的其他节点收到取消信号（CANCELLED），未开始的节点标记 SKIPPED，Run FAILED，事件中有明确的失败节点与原因（AT-09“失败分支有明确状态”）。验收：模拟分支 A 失败，分支 B 为 CANCELLED 或 SUCCEEDED（若已完成）、Merge 及之后为 SKIPPED。
- REQ-004.04 检查点恢复：每个节点完成后保存检查点；Run 重试或 Worker 恢复时已成功节点不重复执行，从未完成节点继续。验收：在第 2 个节点执行中终止 Worker，恢复后第 1 个节点不再调用模型（用量记录数不变）。
- REQ-004.05 限制：整次 Run 共用预算；单 Run 节点数 ≤ 20；整次 Run 超时 = 各节点超时之和与 `WORKFLOW_MAX_TIMEOUT_MS`（默认 30 分钟）的较小值。验收：预算耗尽时后续节点不执行，Run FAILED（`BUDGET_EXCEEDED`）。
- REQ-004.06 事件：节点开始/完成/失败/跳过发出 node.* 事件（nodeId 为图中节点 ID），供运行图实时着色。

### REQ-005 页面

- REQ-005.01 工作流中心 `/workflows`：模板卡片（名称、说明、节点数、参考预算）、只读流程预览、“使用此模板发布任务”跳转 `/jobs/new?workflowId=`。
- REQ-005.02 只读运行图：任务详情与执行详情中，工作流 Run 展示流程图，节点颜色与状态文字由实际事件驱动（等待、运行中、成功、失败、跳过、已取消），边在上游运行中时显示动画；点击节点显示该节点日志与输出；画布可缩放、适应视口，不可编辑。移动端只读查看。
- 验收条件：E2E：使用并行模板发布任务（模拟模型），运行图中两个分支同时显示“运行中”，最终全部“成功”；刷新页面后运行图状态恢复（FR-08 验收“刷新恢复运行图”）。

## 待确认项

1. 并行分支失败策略：假设快速失败（取消其他进行中分支）；如需“其他分支继续完成”需确认。
2. 内置模板的具体内容（本文两个模板为假设）。
3. 工作流 Run 的超时上限（30 分钟）与节点数上限（20）。
