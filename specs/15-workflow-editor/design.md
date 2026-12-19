# 15 工作流可视化编辑器（P1） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- React Flow（@xyflow/react）负责画布、节点连接、自定义节点、编辑体验、运行状态展示，不负责执行 AI（来源：PRD §7.1、§7.3）。
- LangGraph.js 支持条件路由；映射使用受限字段路径，不执行任意 JS（来源：PRD FR-08、§9.3）。
- 可复用模块：09 的 `workflowSchema`、`validateWorkflow`、`compileWorkflow`、`WorkflowGraph`、`Workflow`/`WorkflowVersion` 表、`WorkflowJobProcessor`（[09 design](../09-workflow-templates/design.md)）；07 调试 Run 与 `RunLifecycle`；04 `ToolGateway`；11 Agent 详情页。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 工作流管理接口（关联 REQ-001）
  - 实现方案：`Workflow` 增加 `revision Int`；`PATCH` 使用 `updateMany where {id, revision: expected}` 并 `revision+1`；发布复用 09 的版本表（版本号自增，事务内锁定 workflow 行）；调试 Run：`runs.config_snapshot` 存草稿图（kind=DEBUG，workflow 类型由 `configSnapshot.kind='workflow'` 区分），处理器按类型分派。删除/归档规则按 REQ-001.06。
  - 涉及文件：`apps/api/src/workflows/{workflows.controller.ts,workflows.service.ts}`（修改）、`apps/api/src/workflows/workflow-debug.service.ts`（新增）、`schema.prisma`（修改）。
  - 接口与数据变化：`POST /workflows`、`PATCH /workflows/:id`、`POST /workflows/:id/{validate,publish,test,archive}`、`DELETE /workflows/:id`；`workflows.revision`。
  - 验证方式：`workflows-editor-api.int-spec.ts`（乐观锁、发布校验、AT-17、调试 Run、删除限制）。
  - 完成证据：待开发
- [ ] DES-002 节点类型与校验扩展（关联 REQ-003、REQ-004）
  - 实现方案：contracts 判别联合新增 `condition`（`branches[{id, when:{path, op, value}}]`, `defaultBranchId`；出边带 `sourceHandle = branchId`）、`tool`（`toolId`, `argsMapping`）、`human_review`（`title`, `showFields[]`, `rejectBranch?`）；`validate.ts` 增加 REQ-004 规则与角色检查（ctx 传入用户角色）。
  - 涉及文件：`packages/contracts/src/workflow.ts`（修改）、`packages/workflow-engine/src/validate.ts`（修改）、`packages/workflow-engine/src/conditions.ts`（新增）。
  - 接口与数据变化：工作流 schema 扩展（schemaVersion 保持 1，新增节点类型向后兼容）。
  - 验证方式：`validate-advanced.spec.ts`、`conditions.spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 引擎扩展（关联 REQ-003）
  - 实现方案：Condition 编译为 `addConditionalEdges(nodeId, router)`，router 计算选中分支并把其他分支的下游（直到与选中分支汇合的 Merge 之前）标记 SKIPPED；Merge 节点改为等待“已激活的入边”（State 中记录 `activeEdges`）。Tool 节点：节点函数直接 `toolGateway.invoke`（授权集合 = 该节点的 toolId，经可用性检查）。Human Review：使用 LangGraph `interrupt()`，执行器捕获中断后：NodeRun → WAITING_REVIEW、Run → WAITING、释放租约、写事件 `node.waiting_review`；`POST /runs/:id/nodes/:nodeId/review {decision, comment}`（owner）写入决定并通过 Outbox 重新投递，Worker 以 `Command({resume: decision})` 从检查点恢复；超时由恢复器扫描 `waiting_since` 自动驳回。
  - 涉及文件：`packages/workflow-engine/src/{compile.ts,executor.ts,node-runner.ts}`（修改）、`packages/workflow-engine/src/nodes/{condition.ts,tool.ts,human-review.ts}`（新增）、`apps/api/src/runs/node-review.controller.ts`（新增）、`apps/worker/src/recovery/lease-recoverer.ts`（修改）、`packages/contracts/src/status.ts`（修改）、`schema.prisma`（修改：状态枚举、`node_runs.waiting_since`）。
  - 接口与数据变化：`POST /runs/:id/nodes/:nodeId/review`；Run/NodeRun 新状态；新事件类型 `node.waiting_review`、`node.skipped`。
  - 验证方式：`executor-advanced.int-spec.ts`（条件分支跳过、汇聚、工具节点、人工审核暂停不占 Worker、恢复不重复执行、超时驳回）。
  - 完成证据：待开发
- [ ] DES-004 编辑器前端（关联 REQ-002、REQ-005）
  - 实现方案：`/workflows/:id/edit`：`ReactFlowProvider`；Zustand store 持有 `nodes/edges` 与 `history`（`zundo` 时间旅行中间件，限制 50 步）；左侧 `NodePalette`（HTML5 拖拽 + `screenToFlowPosition`）；`onConnect` 时做即时规则（禁止自连、禁止重复边）；右侧 `NodeConfigPanel` 按类型渲染 RHF 表单，映射选择器根据上游节点列出可选路径；`useAutosave`（3 秒防抖，携带 revision，409 时提示“草稿已在别处更新”并提供重新加载）；校验问题面板 + 节点 `className` 高亮；调试运行面板复用 09 `WorkflowGraph` 与 08 `useRunStream`；`useMediaQuery` < 768 px 时渲染只读图。市场详情页“添加到工作流”Modal。
  - 涉及文件：`apps/web/src/features/workflow-editor/*`、`src/pages/WorkflowEditor.tsx`（新增）、`src/pages/{Workflows,AgentDetail}.tsx`、`src/router.tsx`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`history.spec.ts`（撤销/重做）；Playwright `e2e/workflow-editor.spec.ts`（REQ-002 验收路径、409 冲突提示、移动端只读、添加到工作流）。
  - 完成证据：待开发
- [ ] DES-005 人工审核前端（关联 REQ-003.03）
  - 实现方案：任务详情在收到 `node.waiting_review` 事件时显示 `HumanReviewCard`（上游输出摘要、通过/驳回 + 意见），提交后调用节点审核接口；运行图节点显示“等待审核”。
  - 涉及文件：`apps/web/src/features/runs/HumanReviewCard.tsx`（新增）、`src/pages/JobDetail.tsx`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/human-review.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. **PRD 之外的依赖**：zundo（Zustand 撤销/重做中间件）。
2. 状态机扩展（WAITING、WAITING_REVIEW）：同 requirements.md 待确认 1，确认前 DES-003 的人工审核部分不开发。
