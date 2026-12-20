# 15 跨服务固定工作流模板 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 编排：P0 DAG 状态机，`packages/orchestration`（DAG compiler/state）；BullMQ 负责排队与调用生命周期（来源：PRD §7.1、§7.4、FR-11）。
- 现状：`packages/workflow-engine` 为 01 创建的空骨架，本目录改为在 `packages/orchestration` 实现，`workflow-engine` 包删除或改名（来源：现有代码）。
- 复用：13 的状态机、事件写入、dispatch Worker、报价与受理；12 匹配；11 报价计算。
- 前端：React Flow（PRD §7.1，只读模式）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 定义 Schema 与校验器（关联 REQ-001）
  - 实现方案：`packages/contracts/src/workflow.ts`（Zod）；`packages/orchestration/src/dag/validate.ts`（结构规则、映射白名单正则、拓扑排序判环、上游可达性），返回全部错误。
  - 涉及文件：`packages/contracts/src/workflow.ts`、`packages/orchestration/src/dag/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`workflow-validate.spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 存储、模板种子与查询（关联 REQ-002）
  - 实现方案：`Workflow(id, ownerId?, name, builtin, status)`、`WorkflowVersion(id, workflowId, version, graph Json)`（触发器禁止修改）；种子两个模板；`WorkflowsController` 列表与详情（候选数与报价区间调用 12/11）。
  - 涉及文件：schema、迁移、`prisma/seed.ts`、`apps/api/src/workflows/*`（新增）。
  - 接口与数据变化：`GET /workflows`、`GET /workflows/:id`。
  - 验证方式：`workflows.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 模板报价与受理（关联 REQ-003）
  - 实现方案：扩展 13 `JobsService.quote/create` 的 `template` 分支：逐节点生成报价项与数据接收说明；受理时写 `Run.workflowVersionId`、每节点 Subtask/Assignment/NodeRun 及冻结的执行定义快照（`NodeRun.definition Json`）；Outbox `workflow.start`。
  - 涉及文件：`apps/api/src/jobs/template-quote.ts`（新增）、`jobs.service.ts`（修改）。
  - 接口与数据变化：报价与受理请求增加 template 模式。
  - 验证方式：`jobs-template.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 DAG 编排器（关联 REQ-004）
  - 实现方案：`packages/orchestration/src/dag/engine.ts` 纯函数 `nextReady(graph, nodeStates)`、`onNodeTerminal`（阻断与跳过计算）、`resolveInput(mapping, outputs)`；`apps/worker/src/queues/workflow-control.ts`：加锁（Run 行锁）读取节点状态 → 计算 → 条件更新 READY 并投递 dispatch；13 的节点终态写入后投递 `workflow.node-terminal` 到 workflow-control；单节点 Run 也走同一编排器（单节点图），保证唯一推进者。
  - 涉及文件：`packages/orchestration/src/dag/engine.ts`、`apps/worker/src/queues/workflow-control.ts`（新增）、13 dispatch 终态回调（修改）。
  - 接口与数据变化：新增 `workflow-control` 队列。
  - 验证方式：`dag-engine.spec.ts`、`workflow-run.int-spec.ts`（串行、并行、失败阻断、恢复）。
  - 完成证据：待开发
- [ ] DES-005 工作流中心与只读运行图（关联 REQ-005）
  - 实现方案：`@xyflow/react` 只读模式；节点组件按状态着色与文字；订阅 14 的 `useRunEvents`。
  - 涉及文件：`apps/web/src/pages/workflows/*`、`apps/web/src/features/workflow-graph/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/workflow-template.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. `packages/workflow-engine` 的处理：假设改名为 `packages/orchestration`（与 PRD §7.4 一致）。
2. 单节点 Run 也经编排器推进：保证唯一推进者，代价是多一次队列跳转。
