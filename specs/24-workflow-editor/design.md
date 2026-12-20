# 24 工作流可视化编辑器（P1） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 画布：React Flow（`@xyflow/react`）负责画布与运行状态展示，不负责执行（来源：PRD §7.1、FR-12）。
- 编排：`packages/orchestration` DAG 状态机与 `workflow-control` 队列；结构校验器（来源：15 设计）。
- 工作流 JSON 与白名单映射（来源：PRD §11.4）。
- 工具节点：`packages/tools` 工具注册中心与工具网关（来源：04 实现，`packages/tools/src/gateway.ts`）。
- 前端：React + Ant Design + Zustand + TanStack Query（来源：`apps/web/package.json`）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 工作流存储与版本（关联 REQ-001）
  - 实现方案：复用 15 的 `Workflow`/`WorkflowVersion` 表，增加 `kind`（TEMPLATE/CUSTOM）与草稿 `draftGraph`、`draftVersion`（乐观锁）；发布时在事务中写入版本快照（图 + 节点服务版本、价格版本、Schema 摘要）。
  - 涉及文件：`packages/database/prisma/schema.prisma`、`apps/api/src/workflows/*`（扩展 15 模块）。
  - 接口与数据变化：`POST/GET/PATCH /workflows`、`POST /workflows/:id/publish`。
  - 验证方式：`workflows-custom.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 校验器扩展（关联 REQ-002）
  - 实现方案：在 `packages/orchestration/src/validate.ts` 增加分支收敛、类型兼容、数据政策链校验；前端直接引用同一包（纯 TS，无 Node 依赖）。
  - 涉及文件：`packages/orchestration/src/validate.ts`（修改）。
  - 接口与数据变化：`POST /workflows/:id/validate`。
  - 验证方式：`validate.spec.ts` 新增用例。
  - 完成证据：待开发
- [ ] DES-003 P1 节点执行（关联 REQ-003）
  - 实现方案：编排器节点处理器注册表增加 `condition`（纯函数求值）、`tool`（经 `packages/tools` 网关调用，复用其幂等与结算钩子）、`humanReview`（节点置 WAITING_REVIEW，审批接口推进，Worker 定时处理超时）。
  - 涉及文件：`packages/orchestration/src/nodes/{condition,tool,human-review}.ts`（新增）、`apps/api/src/workflows/review-node.controller.ts`（新增）、13 状态机（增加 WAITING_REVIEW）。
  - 接口与数据变化：`POST /runs/:id/nodes/:nodeId/review {decision}`。
  - 验证方式：`nodes.spec.ts`、`human-review.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 编辑器页面（关联 REQ-004、REQ-005）
  - 实现方案：`features/workflow-editor`：Zustand store（图状态 + zundo 撤销重做）、节点库、配置抽屉（RHF + Zod）、校验结果面板、发布与运行按钮；只读模式复用 15 运行图组件；市场详情加「加入工作流」。
  - 涉及文件：`apps/web/src/features/workflow-editor/*`（新增）、`apps/web/src/pages/workflows/*`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/workflow-editor.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
