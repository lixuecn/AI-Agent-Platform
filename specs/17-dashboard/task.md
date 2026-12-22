# 17 工作台 Dashboard — 任务

前置目录：[13](../13-job-dispatch/task.md)、[16](../16-acceptance-reviews/task.md)、[10](../10-service-governance/task.md)、[11](../11-pricing-rewards/task.md)。

- [x] TASK-001 三视图统计接口
  - 关联：REQ-001、REQ-002、REQ-003；DES-001
  - 前置依赖：[13 TASK-009](../13-job-dispatch/task.md)；[10 TASK-003](../10-service-governance/task.md)；[11 TASK-004](../11-pricing-rewards/task.md)
  - 验证：`dashboard.int-spec.ts`。
  - 证据（2026-12-22，Codex CR 第 7 轮通过）：`dashboard.int-spec.ts` 9/9、`dashboard-wait.spec.ts` 6/6；`pnpm test` 18/18（api 341）；`pnpm typecheck` / `pnpm lint` 17/17。各轮问题与修复见 design.md「CR 记录」。
- [x] TASK-002 工作台页面
  - 关联：REQ-004；DES-002
  - 前置依赖：TASK-001
  - 验证：`e2e/dashboard.spec.ts`。
  - 证据（2026-12-22，Codex CR 第 7 轮通过）：`pnpm test:e2e` 50/50（含 `dashboard.spec.ts`）；web 76/76（含 `dashboard-page.spec.tsx`、`session-cache.spec.tsx`）。

## 不修复项与后续事项

- A8 BullMQ 优先级计数 32 位回绕（不修复）：本项目生产代码未使用 BullMQ 优先级与限流，回绕需同一队列累计约 43 亿次优先级入队；启用优先级时再补跨回绕候选与测试。
- 队列最老等待时长的已知边界：普通等待从消费端最多检查 50 个、优先级候选最多 200 个；事件流已裁剪、超出扫描上限或超时时按退回值估计（重试取最近一次开始处理、延迟取到期时刻）；时钟偏差容限 5 秒。
- 后续（Codex 第 7 轮）：可补“零计数候选恰好填满上限”的集成回归测试（当前生产不使用优先级）。
