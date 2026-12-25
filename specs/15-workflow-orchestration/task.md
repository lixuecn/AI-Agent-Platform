# 15 跨服务固定工作流模板 — 任务

前置目录：[13](../13-job-dispatch/task.md)、[14](../14-realtime-artifacts/task.md)。

- [x] TASK-001 工作流定义 Schema 与结构校验器
  - 关联：REQ-001；DES-001
  - 前置依赖：[13 TASK-002](../13-job-dispatch/task.md)（实现放在已有的 `packages/workflow-engine`，见 design 技术背景）
  - 验证：`packages/workflow-engine/test/workflow-validate.spec.ts`。
  - 证据（2026-12-21）：workflow-validate.spec.ts 9 passed；Codex CR 第 6 轮通过。
- [x] TASK-002 存储、模板种子与查询接口
  - 关联：REQ-002；DES-002
  - 前置依赖：TASK-001；[07 TASK-001](../07-agent-registry/task.md)（能力字典）
  - 验证：`apps/api/test/jobs-template.int-spec.ts`（15 REQ-002 组）。
  - 证据（2026-12-21）：jobs-template.int-spec.ts REQ-002 组与 CR I-04 组通过；Codex CR 第 6 轮通过。
- [x] TASK-003 DAG 编排器与 workflow-control 队列
  - 关联：REQ-004；DES-004
  - 前置依赖：TASK-001；[13 TASK-006](../13-job-dispatch/task.md)
  - 验证：`packages/workflow-engine/test/dag-engine.spec.ts`、`apps/worker/test/workflow-run.int-spec.ts`。
  - 证据（2026-12-21）：dag-engine.spec.ts 11 passed、workflow-run.int-spec.ts 35 passed；Codex CR 第 6 轮通过。
- [x] TASK-004 模板报价与受理
  - 关联：REQ-003；DES-003
  - 前置依赖：TASK-002、TASK-003；[13 TASK-004](../13-job-dispatch/task.md)
  - 验证：`apps/api/test/jobs-template.int-spec.ts`（15 REQ-003 组）。
  - 证据（2026-12-21）：jobs-template.int-spec.ts REQ-003 组通过（文件 9 passed）；Codex CR 第 6 轮通过。
- [x] TASK-005 工作流中心与只读运行图
  - 关联：REQ-005；DES-005
  - 前置依赖：TASK-004；[14 TASK-003](../14-realtime-artifacts/task.md)
  - 验证：`apps/web/e2e/workflow-template.spec.ts`。
  - 证据（2026-12-21）：workflow-template.spec.ts 通过（E2E 47 passed）；Codex CR 第 6 轮通过。

## 验收状态（2026-12-21）

- Codex CR 第 1 轮：不通过（3 阻断、5 重要、3 建议），已全部修复。
- Codex CR 第 2 轮：不通过（第 1 轮 8 项确认修复、3 项部分修复；新增 R2-B01/B02、R2-I01/I02/I03、R2-S01/S02），已全部修复，修复说明见 design.md DES-003/DES-004 的“CR 第 1/2 轮修复”。
- Codex CR 第 3 轮（用户授权）：不通过（第 2 轮 7 项全部确认修复；新增 R3-B01、R3-I01、R3-I02、R3-S01、R3-S02），已全部修复，修复说明见 design.md DES-004 的“CR 第 3 轮修复”。
- Codex CR 第 4 轮（用户授权）：不通过（R3 5 项全部确认修复；新增 R4-B01 阻断、R4-I01 重要、R4-S01 建议），已全部修复，修复说明见 design.md DES-004 的“CR 第 4 轮修复”。
- Codex CR 第 5 轮（用户授权，整体审查；约定无阻断/重要即通过）：不通过（R4 3 项全部确认修复；0 阻断、4 重要 R5-I01~I04、2 建议 R5-S01/S02），4 项重要已全部修复，修复说明见 design.md DES-004 的“CR 第 5 轮修复”。
- 每项修复都有回归测试，并已验证：临时去掉修复后对应测试失败，恢复后通过。
- Codex CR 第 6 轮（用户授权）：**通过**（第 5 轮 4 项重要全部确认修复；0 阻断、0 重要、2 建议 R6-S01/S02，均为测试加强，已采纳：重复投递后再次断言事件唯一与先后顺序、不再改写 UNKNOWN 调用的重试时间）。
- 最终本地验证（2026-12-21）：`pnpm typecheck` 17/17、`pnpm lint` 17/17、`pnpm test` 全部通过（worker 110、api 287、workflow-engine 20、web 48、contracts 71、database 129、tools 136、agent-gateway 96、service-governance 22）、`pnpm test:e2e` 47 passed、`pnpm test:provider` 46 passed；R6 测试加强后 `workflow-run.int-spec.ts` 35 passed。
- 已知遗留（建议级，不阻塞验收）：
  - R5-S01：并行分支仍在长时间执行时，另一分支丢失的推进只在“无进行中节点”或总期限到达后由恢复器补投，独立后继节点会延迟启动（不影响正确性，内置模板影响有限）。
  - R5-S02：调用认领 SENT 后先发事件通知再发 HTTP，通知慢时扩大认领与实际发送之间的窗口、推迟心跳启动（SENT 已按在途处理，发送前仍复算期限）。

## 后续事项（来自其他目录）

- [ ] **工作流中的长任务节点**。13 已把单节点执行期限放宽到 24 小时（[13 长任务支持](../13-job-dispatch/design.md#长任务支持2026-12-25用户决定)），但工作流总期限仍受 `WORKFLOW_MAX_TIMEOUT_MS`（默认 30 分钟）约束，节点级 `timeoutSeconds` 最大 1800 秒。长任务 Agent 放进工作流时会被提前截断，需要决定工作流期限的上限与配置方式。
