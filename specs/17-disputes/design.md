# 17 争议中心（P1） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 表 `disputes(id, job_id, reason, status, resolution)`；Job 状态 DISPUTED（来源：PRD §8、§4.4）。
- 积分调整通过冲正/补偿记录，保留理由与操作人（来源：PRD FR-10）。
- 可复用模块：07 附件上传与 `transitionJob`；10 `RedoResolutionService` 的重做逻辑、`redo_requests`；03 `adjust`（补偿流水）；13 管理端布局、原因 Modal、审计约定（[13 design](../13-admin-console/design.md)）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 数据模型（关联 REQ-001、REQ-003）
  - 实现方案：`Dispute`：id、jobId、requesterId、description、claim（REDO/REFUND/OTHER）、status（OPEN/NEED_INFO/RESOLVED/REJECTED/WITHDRAWN）、jobStatusBefore、resolutionType?（REDO/REFUND/REJECT）、refundAmount?、resolution?、resolvedBy?、resolvedAt?、createdAt；部分唯一索引 `(job_id) WHERE status IN ('OPEN','NEED_INFO')`。`DisputeEntry`（时间线）：id、disputeId、authorId、kind（SUBMIT/SUPPLEMENT/REQUEST_INFO/RESOLVE/WITHDRAW）、content、attachmentIds String[]、createdAt。`artifacts` 增加 `disputeId?` 关联证据。
  - 涉及文件：`packages/database/prisma/schema.prisma`（修改）、迁移。
  - 接口与数据变化：新增 2 张表。
  - 验证方式：`disputes-constraints.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 用户端接口（关联 REQ-001、REQ-002）
  - 实现方案：`DisputesController`：`POST /disputes`（资格校验：状态、窗口、次数、进行中唯一；事务内创建争议、首条时间线、关联附件、Job → DISPUTED）、`GET /disputes`、`GET /disputes/:id`、`POST /disputes/:id/supplement`、`POST /disputes/:id/withdraw`（恢复 `jobStatusBefore`）。
  - 涉及文件：`apps/api/src/disputes/{disputes.module.ts,disputes.controller.ts,disputes.service.ts}`、`packages/contracts/src/disputes.ts`（新增）；`packages/contracts/src/status.ts`（修改：DISPUTED 转移规则）。
  - 接口与数据变化：`GET/POST /disputes` 等。
  - 验证方式：`disputes.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 管理端处理（关联 REQ-003）
  - 实现方案：`AdminDisputesController`：`GET /admin/disputes`、`GET /admin/disputes/:id`、`POST /admin/disputes/:id/{request-info,redo,refund,reject}`；redo 复用 `createRunForJob` 与重做上限检查；refund：校验金额 ≤ 该任务 SETTLE 消耗之和 → `adjust(userId, +amount, reason, adminId, 'dispute:<id>:refund')`（ledger 类型新增 `DISPUTE_REFUND`）→ Job → COMPLETED；全部写审计。
  - 涉及文件：`apps/api/src/admin/admin-disputes.controller.ts`、`apps/api/src/disputes/dispute-resolution.service.ts`（新增）、`packages/database/src/repositories/credits.ts`（修改：新流水类型）。
  - 接口与数据变化：管理端争议接口；流水类型 `DISPUTE_REFUND`。
  - 验证方式：`dispute-resolution.int-spec.ts`（四种处理、幂等、对账）。
  - 完成证据：待开发
- [ ] DES-004 页面（关联 REQ-004）
  - 实现方案：`/disputes`、`/disputes/:id`（antd Timeline 展示时间线）、任务详情“发起争议”按钮（满足资格时显示）；管理端 `/admin/disputes`。
  - 涉及文件：`apps/web/src/features/disputes/*`、`src/pages/{Disputes,DisputeDetail}.tsx`、`src/pages/admin/Disputes.tsx`（新增）、`src/pages/JobDetail.tsx`、`src/router.tsx`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/disputes.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 新增积分流水类型 `DISPUTE_REFUND`（补偿记录，符合 PRD 追加式流水原则）。
2. 其余同 requirements.md。
