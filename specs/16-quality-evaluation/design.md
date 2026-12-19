# 16 质量评估与有限反馈循环（P1） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 质量评估流程：格式/产物完整性程序校验 → 独立评估 Agent → 用户确认；维度与依据（来源：PRD FR-11）。
- 反馈循环用显式有限重试结构建模，普通 DAG 禁止循环（来源：PRD FR-08）。
- 可复用模块：05 `createAgentRun`（结构化输出 outputSchema）；07 `RunLifecycle`/结果处理、`artifacts`；09/15 工作流 schema、校验器、编译器（[15 design](../15-workflow-editor/design.md)）；10 验收面板与 `RedoResolutionService`；06 内置 Agent 种子。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 评估数据与程序校验（关联 REQ-001）
  - 实现方案：`Job.evaluationEnabled Boolean`；新表 `QualityReport`：id、runId（唯一）、checks Json（`[{key, passed, message}]`）、scores Json?（`{requirementMatch, completeness, accuracy, technicalValidation: {score, rationale}}`）、status（COMPLETED/PARTIAL/FAILED）、failureReason?、evaluatorAgentVersionId?、createdAt。`programmaticChecks(job, runOutput, artifacts, storage)` 纯逻辑 + 存储读取校验 sha256。
  - 涉及文件：`packages/database/prisma/schema.prisma`（修改）、`packages/agent-runtime/src/evaluation/checks.ts`（新增）。
  - 接口与数据变化：`jobs.evaluation_enabled`；新增 `quality_reports` 表。
  - 验证方式：`checks.spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 评估阶段（关联 REQ-002、REQ-003）
  - 实现方案：Worker 结果处理在 Run 成功、`evaluationEnabled` 时追加评估阶段（Run 仍为 RUNNING，发出 `evaluation.started/completed` 事件），完成后再进入 SUCCEEDED。种子新增内置“质量评估 Agent”（outputSchema 为四维度结构）；选择时排除生成 Agent。评估异常被捕获写入报告 FAILED，不影响 Run 成功。`GET /jobs/:id` 返回 `qualityReport`；验收面板展示（“AI 评估，仅供参考”）。创建任务表单增加开关。
  - 涉及文件：`apps/worker/src/run-lifecycle/evaluation-stage.ts`（新增）、`apps/worker/src/run-lifecycle/result-handler.ts`（修改）、`packages/database/prisma/seed/builtin-agents.ts`（修改）、`apps/web/src/features/acceptance/QualityReportCard.tsx`（新增）、`src/pages/{JobNew,JobDetail}.tsx`（修改）。
  - 接口与数据变化：新增事件类型 `evaluation.started`、`evaluation.completed`。
  - 验证方式：`evaluation.int-spec.ts`（报告四维度、失败不影响成功、无积分变化）；`e2e/quality-report.spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 评审循环节点（关联 REQ-004）
  - 实现方案：contracts 新增节点类型 `review_loop`（`producer:{agentId, version, inputMapping}`、`reviewer:{agentId, version}`、`maxIterations`、`budgetCap`）；评审 Agent 版本必须声明 `{pass, feedback}` 输出 schema（校验器检查）；节点内部在单个 LangGraph 节点函数中循环（循环不暴露为图中的环，保持 DAG），每次迭代 `iteration` 计入 NodeRun（attempt 字段）并发出 `node.iteration` 事件；预算上限通过包装 `budget.canSpend`（累计本节点消耗）实现；未通过输出 `needsManualReview: true`，Run 结果携带该标记，Job 详情显示提示。编辑器（15）节点库新增该类型与配置表单。
  - 涉及文件：`packages/contracts/src/workflow.ts`、`packages/workflow-engine/src/validate.ts`（修改）、`packages/workflow-engine/src/nodes/review-loop.ts`（新增）、`apps/web/src/features/workflow-editor/nodes/ReviewLoopNode.tsx`（新增）。
  - 接口与数据变化：工作流节点类型扩展；事件 `node.iteration`。
  - 验证方式：`review-loop.int-spec.ts`（2 次通过、始终不通过、预算上限）。
  - 完成证据：待开发
- [ ] DES-004 重做预算上限（关联 REQ-005）
  - 实现方案：`RedoResolutionService.approve` 增加 `JOB_REDO_MAX_BUDGET` 检查。
  - 涉及文件：`apps/api/src/acceptance/redo-resolution.service.ts`（修改）。
  - 接口与数据变化：环境变量 `JOB_REDO_MAX_BUDGET`。
  - 验证方式：`redo-resolution.int-spec.ts` 新增用例。
  - 完成证据：待开发

## 待确认项

1. 评审循环在单个节点函数内循环而非图中显式环：满足“普通 DAG 禁止环”，同时保证次数可控。
2. 其余同 requirements.md。
