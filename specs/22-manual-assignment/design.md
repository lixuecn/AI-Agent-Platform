# 22 手动邀请与开发者接单（P1） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- Assignment 状态机与受理事务：13（来源：13 设计）。
- 编排推进：15 DAG 编排器（来源：15 设计）。
- 替换范围规则：21 `FailoverService`（来源：21 设计）。
- 通知：16 的站内通知最小实现（来源：16 设计）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 邀请、接受、拒绝与超时（关联 REQ-001、REQ-002）
  - 实现方案：受理时按版本 `autoAccept` 决定 Assignment 初始状态；`AssignmentsController` accept/decline（开发者归属判定、条件更新、幂等）；Worker 定时扫描过期 PROPOSED → EXPIRED；接受后投递编排器。
  - 涉及文件：`apps/api/src/assignments/*`、`apps/worker/src/jobs/assignment-expiry.ts`（新增）、13 受理（修改）。
  - 接口与数据变化：`POST /assignments/:id/accept|decline`。
  - 验证方式：`assignments.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 替换（关联 REQ-003）
  - 实现方案：DECLINED/EXPIRED 事件调用 21 `FailoverService` 的范围判定与替换。
  - 涉及文件：`apps/api/src/assignments/replace.ts`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`assignment-replace.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 开发者邀请页面（关联 REQ-004）
  - 实现方案：`/developer/assignments` 列表与操作；摘要从 DataConsent 允许字段生成。
  - 涉及文件：`apps/web/src/pages/developer/assignments/*`（新增）。
  - 接口与数据变化：`GET /developer/assignments`。
  - 验证方式：`e2e/developer-assignments.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
