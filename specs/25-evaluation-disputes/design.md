# 25 自动评估、有限反馈循环与争议（P1） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD、现有代码与前序目录设计。

- 产物校验：14 artifact-ingest 的类型/结构/解码校验（来源：14 设计）；图片解码复用 04 的 sharp 校验（来源：`packages/tools/src/providers/image-validate.ts`）。
- 外部调用与报价：09 网关、13 报价与外发授权、11 报价项（来源：各目录设计）。
- 编排：`packages/orchestration` 编排器与校验器、24 节点处理器注册表（来源：15、24 设计）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。
- 积分冲正/补偿：03 积分仓储（`packages/database` 中的冲正与调整）、11 奖励账簿（来源：03 实现、11 设计）。
- 验收与重做：10 人工处理服务（来源：16 设计）。
- 附件：13 附件上传与 14 扫描（来源：13、14 设计）。
- 审计：02 审计日志模块（来源：02 实现）。

## 设计项

- [ ] DES-001 评估报告与程序检查（关联 REQ-001、REQ-004）
  - 实现方案：`EvaluationReport(runId, nodeRunId, kind CHECK/AGENT, status, scoresJson, detailsJson)`；节点成功事件触发检查任务（复用 artifact-ingest Worker 后置步骤）。
  - 涉及文件：`apps/worker/src/evaluation/checks.ts`（新增）、schema。
  - 接口与数据变化：`GET /runs/:id/evaluations`。
  - 验证方式：`checks.spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 独立评估服务（关联 REQ-002）
  - 实现方案：报价请求增加 `evaluation: true`，12 匹配能力 `evaluate.quality` 并排除同开发者；评估作为附加节点挂在被评估节点后；输出契约在 `packages/contracts/src/evaluation.ts`。
  - 涉及文件：`apps/api/src/jobs/quote.ts`（修改）、`packages/contracts/src/evaluation.ts`（新增）。
  - 接口与数据变化：报价项类型增加 EVALUATION。
  - 验证方式：`evaluation-quote.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 Loop 结构（关联 REQ-003）
  - 实现方案：工作流 JSON 增加 `loop` 节点（`body` 子图、`maxIterations`、`exit` 条件）；校验器允许且仅允许 loop 内的回边；编排器按轮次展开 NodeRun（`iteration` 字段）；冻结按最大轮次预留。
  - 涉及文件：`packages/orchestration/src/{schema,validate,engine}.ts`（修改）、`packages/orchestration/src/nodes/loop.ts`（新增）。
  - 接口与数据变化：NodeRun 增加 `iteration`。
  - 验证方式：`loop.spec.ts`、`loop.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 验收面板展示（关联 REQ-004）
  - 实现方案：16 的验收面板增加评估区块。
  - 涉及文件：`apps/web/src/features/acceptance/*`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/evaluation.spec.ts`。
  - 完成证据：待开发
- [ ] DES-005 争议模型与发起（关联 REQ-005）
  - 实现方案：`Dispute(id, jobId, openerId, reason, description, status OPEN/RESPONDED/RESOLVED, respondDeadline, resolveDeadline, resolution, resolvedBy)`、`DisputeEvidence`、`DisputeMessage`；发起事务内条件更新 Job 状态。
  - 涉及文件：schema、`apps/api/src/disputes/*`（新增）、13 状态机（DISPUTED 转移）。
  - 接口与数据变化：`GET/POST /disputes`、`GET /disputes/:id`。
  - 验证方式：`disputes.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-006 回应与时限（关联 REQ-006）
  - 实现方案：开发者回应接口（归属校验）；Worker 定时扫描超期写告警。
  - 涉及文件：`apps/api/src/disputes/respond.ts`、`apps/worker/src/jobs/dispute-deadline.ts`（新增）。
  - 接口与数据变化：`POST /developer/disputes/:id/respond`。
  - 验证方式：`disputes-respond.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-007 裁决（关联 REQ-007）
  - 实现方案：`DisputeResolutionService` 在单事务中执行退款冲正、奖励冲正、Job 状态与审计；业务键 `dispute:{id}:resolve`。
  - 涉及文件：`apps/api/src/admin/disputes/*`（新增）。
  - 接口与数据变化：`POST /admin/disputes/:id/resolve`。
  - 验证方式：`disputes-resolve.int-spec.ts`（含对账）。
  - 完成证据：待开发
- [ ] DES-008 页面（关联 REQ-008）
  - 实现方案：`/disputes`、开发者回应抽屉、`/admin/disputes`。
  - 涉及文件：`apps/web/src/pages/disputes/*`、`apps/web/src/pages/admin/disputes/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/disputes.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
