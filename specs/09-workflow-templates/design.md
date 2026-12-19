# 09 多 Agent 预置工作流 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 执行引擎：LangGraph.js 根据版本化工作流定义构建执行图，维护共享 State，支持并行、检查点、条件路由；BullMQ 只负责整次 Run 入队，不调度节点（来源：PRD FR-08、§7.3）。
- 代码位置：`packages/workflow-engine`（LangGraph.js、state、graph compiler）（来源：PRD §7.4）。
- 工作流 JSON 与受限字段路径映射（来源：PRD §9.3）。
- 前端只读流程视图；React Flow（@xyflow/react）负责画布与运行状态展示（来源：PRD §3、§7.1、§7.3）。
- 可复用模块：05 `createAgentRun`；07 `transitionRun`、`appendRunEvent`、`OutboxDispatcher`、`AgentJobProcessor` 的租约/心跳/取消/结果处理、`JobsService.create`；06 `resolveRunnableVersion`、内置 Agent 种子；08 `useRunStream`、`RunLogs`、`OutputView`。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 定义 schema 与校验器（关联 REQ-001）
  - 实现方案：`packages/contracts/src/workflow.ts`：Zod 判别联合定义节点类型（start/agent/parallel/merge/end，P1 类型在 15 扩展）与映射 `mappingSourceSchema`（正则 `^(job\.input\.(text|[a-zA-Z_][\w]*)|nodes\.[a-zA-Z0-9_-]+\.output\.(text|json(\.[a-zA-Z_][\w]*)+))$` 或 `{literal}`）。`packages/workflow-engine/src/validate.ts`：`validateWorkflow(graph, ctx)` 纯函数 + 可注入的异步检查（可运行判定、参考积分），依次执行结构规则（唯一 start、ID 唯一、悬空边、Kahn 拓扑排序检测环、可达性 BFS、parallel/merge 度数、映射上游检查用祖先集合），汇总 `ValidationIssue[]{code, nodeId?, edgeId?, message}`。
  - 涉及文件：`packages/contracts/src/workflow.ts`、`packages/workflow-engine/src/{validate.ts,graph-utils.ts,index.ts}`（新增）。
  - 接口与数据变化：共享 schema。
  - 验证方式：`validate.spec.ts`（每条规则反例 + 两个模板）。
  - 完成证据：待开发
- [ ] DES-002 数据模型与模板种子（关联 REQ-002）
  - 实现方案：`Workflow`：id、ownerId、name、description、status（DRAFT/PUBLISHED/ARCHIVED）、isBuiltin、publishedVersionId?、draftGraph Json?（P1 使用）、timestamps。`WorkflowVersion`：id、workflowId（Restrict）、version、graph Json、createdAt；唯一 (workflowId, version)；触发器禁止更新 graph。`runs.workflow_version_id` 外键。种子：两个内置模板（固定 UUID，引用 06 内置 Agent 的 v1）。`WorkflowsController`：`GET /workflows`、`GET /workflows/:id`。
  - 涉及文件：`packages/database/prisma/schema.prisma`（修改）、迁移、`packages/database/prisma/seed/builtin-workflows.ts`（新增）、`apps/api/src/workflows/{workflows.module.ts,workflows.controller.ts,workflows.service.ts}`（新增）。
  - 接口与数据变化：新增 2 张表；`GET /workflows`、`GET /workflows/:id`。
  - 验证方式：`workflows.int-spec.ts`（查询、版本不可改）、`seed.int-spec.ts`（追加）。
  - 完成证据：待开发
- [ ] DES-003 图编译与执行（关联 REQ-004）
  - 实现方案：`compileWorkflow(graph, deps)` → LangGraph `StateGraph`：State 通道 `outputs: Record<nodeId, NodeOutput>`（reducer 合并对象）、`failed?: {nodeId, code}`；每个 agent 节点注册为 graph node（parallel/merge/start/end 编译为直通节点），边按定义添加；LangGraph 的超步（superstep）模型天然使同层独立节点并发执行，merge 节点等待所有入边。节点函数：检查 `signal` → 解析映射 → 写 NodeRun RUNNING + `node.started` → `createAgentRun`（预算共享 holdId、`nodeId` 为图节点 ID）→ 成功写 outputs 与 NodeRun SUCCEEDED。失败时节点函数抛出 `NodeFailedError`；执行器捕获后 abort 共享 `AbortController`（其他分支收到取消 → NodeRun CANCELLED），并把未开始节点批量置 SKIPPED，发出事件。检查点：`@langchain/langgraph-checkpoint-postgres` 的 `PostgresSaver`，`thread_id = runId`；恢复执行时以相同 thread 调用 `graph.invoke(null, config)` 从最近检查点继续；同时节点函数开头检查 NodeRun 是否已 SUCCEEDED（双保险，防止重复调用模型）。
  - 涉及文件：`packages/workflow-engine/src/{compile.ts,state.ts,node-runner.ts,mapping.ts,executor.ts,checkpoint.ts}`（新增）。
  - 接口与数据变化：checkpoint 表（由 PostgresSaver `setup()` 创建，放入迁移脚本）。
  - 验证方式：`mapping.spec.ts`、`executor.int-spec.ts`（串行顺序、并行重叠、汇总等待、分支失败状态、预算耗尽、检查点恢复不重复调用）。
  - 完成证据：待开发
- [ ] DES-004 工作流任务与队列（关联 REQ-003）
  - 实现方案：`JobsService.create` 增加 `mode=workflow` 分支：加载工作流版本 → `validateWorkflow`（含可运行判定与预算）→ 事务内创建 Job（mode WORKFLOW）、Run（workflowVersionId）、hold、Outbox（type `workflow.dispatch`）。派发器按 type 选择 `workflow-jobs` 队列。Worker `WorkflowJobProcessor` 复用 07 的租约、心跳、取消订阅、结果处理（抽取为 `RunLifecycle` 公共模块），执行体换成 `executeWorkflow`。`/jobs/estimate` 支持 workflowId（各节点参考积分之和）。
  - 涉及文件：`apps/api/src/jobs/jobs.service.ts`（修改）、`packages/contracts/src/jobs.ts`（修改）、`apps/worker/src/outbox/dispatcher.ts`（修改）、`apps/worker/src/run-lifecycle/*`（从 agent-jobs 抽取，新增）、`apps/worker/src/workflow-jobs/processor.ts`（新增）。
  - 接口与数据变化：`POST /jobs` 支持 workflow 模式；队列 `workflow-jobs`。
  - 验证方式：`workflow-job.int-spec.ts`（版本固定、AT-17）；07 原有 Worker 测试保持通过（回归）。
  - 完成证据：待开发
- [ ] DES-005 工作流中心与只读运行图（关联 REQ-005）
  - 实现方案：`@xyflow/react` 只读模式（`nodesDraggable=false`、`nodesConnectable=false`、`elementsSelectable` 仅用于点击查看）；`WorkflowGraph` 组件接收 graph 与 `nodeStatus: Record<nodeId, status>`；自定义节点 `AgentNode` 显示 Agent 名称与状态 Tag（颜色 + 文字）；边 `animated` 当源节点 RUNNING；`fitView`、Controls（缩放）。运行图状态来自 08 的 `useRunStream` store（按 node.* 事件更新），刷新时由快照恢复。`/workflows` 模板卡片 + 预览 Modal；`/jobs/new` 支持 `?workflowId` 预选执行方式。
  - 涉及文件：`apps/web/src/features/workflows/*`、`src/pages/Workflows.tsx`（新增）、`src/pages/{JobNew,JobDetail,RunDetail}.tsx`（修改）。
  - 接口与数据变化：无。
  - 验证方式：Playwright `e2e/workflow-run.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. **PRD 之外的依赖**：`@langchain/langgraph`（PRD 指定）、`@langchain/langgraph-checkpoint-postgres`（检查点持久化到现有 PostgreSQL，无需新增存储）、`@xyflow/react`（PRD 指定）。
2. 失败策略、模板内容、上限：同 requirements.md。
