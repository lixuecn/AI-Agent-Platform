# 14 实时事件、日志与成果交付 — 任务

前置目录：[13](../13-job-dispatch/task.md)、[09](../09-agent-gateway/task.md)（TASK-004）。

- [x] TASK-001 artifact-ingest 队列与节点推进
  - 关联：REQ-001；DES-001
  - 前置依赖：[13 TASK-006](../13-job-dispatch/task.md)；[09 TASK-004](../09-agent-gateway/task.md)
  - 验证：`apps/worker/test/artifact-ingest.int-spec.ts`（19 项，含 CR 回归 9 项）、`packages/agent-gateway/test/artifact-download.spec.ts`「14 REQ-001.03」。
- [x] TASK-002 SSE 服务
  - 关联：REQ-002；DES-002
  - 前置依赖：[13 TASK-003](../13-job-dispatch/task.md)（可与 TASK-001 并行）
  - 验证：`apps/api/test/delivery.int-spec.ts`「14 REQ-002 SSE 事件流」（6 项）与「14 CR 第 1 轮回归」（5 项，含第 2 轮 2 项）。
- [x] TASK-003 详情页面实时化与日志
  - 关联：REQ-003、REQ-004；DES-003
  - 前置依赖：TASK-002；[13 TASK-009](../13-job-dispatch/task.md)
  - 验证：`apps/web/e2e/run-realtime.spec.ts`（3 项）、`apps/web/test/safe-markdown.spec.tsx`、`delivery.int-spec.ts`「REQ-003」。
- [x] TASK-004 产物列表、预览与下载
  - 关联：REQ-005；DES-004
  - 前置依赖：TASK-001
  - 验证：`delivery.int-spec.ts`「REQ-005」（2 项）、`apps/web/e2e/artifacts.spec.ts`（2 项）。
- [x] TASK-005 事件保留清理
  - 关联：REQ-006；DES-005
  - 前置依赖：[13 TASK-003](../13-job-dispatch/task.md)
  - 验证：`apps/worker/test/events-retention.int-spec.ts`（3 项）。

## 测试记录（2026-12-21，本机，第 3 轮修复后全量复测）

- `pnpm typecheck`：16/16 通过；`pnpm lint`：通过。
- `pnpm test`：全部通过。
  - contracts 71、database 129、tools 136、web 47、agent-gateway 96；
  - service-governance 22、worker 75、api 277；
  - agent-runtime 13 通过、8 跳过。
- `pnpm test:e2e`：46 项通过（含 14 新增 5 项）。
- `pnpm test:provider`：46 项通过。

## CR 记录

- 第 1 轮（Codex）：未通过，3 个阻断（B-01 最后一个产物入库后崩溃卡住、B-02 迟到的失败判为被拒、B-03 取消中仍继续入库）、9 个重要、4 个建议。均已修复（代码高亮维持后续，见 design.md 差异 11；TRUNCATE/数据库角色移交 19 REQ-005.03），修复说明见 design.md 差异 4、5、8–10、12–14。修复后全量复测见上方测试记录。
- 第 2 轮（Codex）：未通过，1 个阻断、3 个重要、2 个建议：
  - B-01 认领版本取自读到的次数，但条件没校验它，并发时版本错位，第 3 次下载成功仍可能被判失败；
  - I-01 会话守卫查询期间客户端断开，`open` 仍订阅、登记；
  - I-02 Redis 登记丢失后心跳重新登记，能突破 10 条上限；
  - I-03 已终态且超过 500 条事件的 Run 不补齐历史；
  - S-01 恢复器直接取消时遗留 PENDING 产物；
  - S-02 代码高亮（已知延期）。
- 第 2 轮之后：Claude 已核实以上问题属实，并修复 B-01、I-01～I-03、S-01，修复说明见 design.md 差异 4、5、10、12、13。新增回归用例都先确认在修复前失败、修复后通过。全量复测见上方测试记录。
- 第 3 轮（Codex，用户同意追加）：未通过，1 个阻断：B-01-R3，认领条件丢了 `attempts < 3` 上限，第 3 次认领中断后补投触发 CHECK（23514），产物一直处于 PENDING。其余第 2 轮项（I-01～I-03、S-01）确认通过。
- 第 3 轮之后：认领条件改为 `attempts: { equals: 读到的次数, lt: 3 }`，补“第 3 次认领后中断”“直接取消”2 项用例（前者修复前复现 23514）。全量复测见上方测试记录。
- 定向复验（Codex）：**通过**。worker `artifact-ingest` + `events-retention` 22/22 通过，未发现第 1、2 轮并发问题回归。剩余边界（不阻断）：2 分钟租约过期视为处理者中断，第 3 次处理慢于租约时补投方可能先判失败，符合租约设计。

## 后续事项（来自其他目录）

- [ ] **事件流心跳数据库查询持续异常时的关闭条件**：`run-stream.service.ts` 心跳的会话复核查询出错时沿用“继续保持连接”，建议评估连续异常若干次后关闭。（18 回归中已修复关联用户为 null 抛错与定时器未捕获异常。）来源：[18](../18-admin-console/task.md) 第二批 CR 第 2 轮。
