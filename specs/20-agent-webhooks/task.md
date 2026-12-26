# 20 Agent 签名回调与外部流事件（P1） — 任务

前置目录：P0 全部完成（重点 [13](../13-job-dispatch/task.md)、[08](../08-agent-verification-credentials/task.md)、[09](../09-agent-gateway/task.md)）。

- [x] TASK-001 回调密钥生成与轮换
  - 关联：REQ-001；DES-001
  - 前置依赖：[08 TASK-001](../08-agent-verification-credentials/task.md)
  - 验证：`webhook-secrets.int-spec.ts`。
- [x] TASK-002 接收端点、验签与 Inbox 处理
  - 关联：REQ-002、REQ-003；DES-002
  - 前置依赖：TASK-001；[13 TASK-007](../13-job-dispatch/task.md)
  - 验证：`webhooks.int-spec.ts`。
- [x] TASK-003 流式片段与远程取消
  - 关联：REQ-004、REQ-005；DES-003
  - 前置依赖：TASK-002；[13 TASK-008](../13-job-dispatch/task.md)
  - 验证：`delta-buffer.spec.ts`、`cancel-remote.int-spec.ts`。

## 验证记录（2026-12-26）

- Claude 自验：`pnpm typecheck` 17/17、`pnpm lint` 17/17；`pnpm test` 全量通过（临时注释根 `.env` 的 `AGENT_ALLOW_INSECURE_ENDPOINTS`、`VERIFICATION_STUB_FILE`）：api 417、worker 187、web 106、agent-gateway 106、contracts 75、database 129、tools 136、workflow-engine 20、service-governance 22、agent-runtime 17（8 跳过）；`pnpm test:provider` 61/61。
- 实际测试文件与 task 中计划名称的对应：TASK-001/002 → `apps/api/test/webhooks.int-spec.ts`（11 项）；TASK-002/003 → `apps/worker/test/webhook.int-spec.ts`（30 项，含 3×3 终态矩阵、声明跨轮询保留、Inbox 并发认领、截断边界、远程取消认领与恢复）；签名 → `packages/agent-gateway/test/webhook-signature.spec.ts`；事件结构 → `packages/contracts/test/webhook-event.spec.ts`；前端 → `apps/web/test/access-panel.spec.tsx`、`live-run-stream.spec.tsx`；示例服务 → `agent-provider-service/test/webhooks.test.mjs`。
- 反向验证（改回缺陷后对应测试失败，已恢复）：只比交付与否、忽略 markUncertain 返回值、不用截断标记、去掉取消补投、去掉 UUID 规范化、去掉取消尝试认领、去掉在途认领判断。
- Codex 第 1 轮：S-01、S-02、M-01..M-04、A-01、A-02 → 第 2 轮确认 7 项关闭；M-04 补投重复发送（第 2 轮引入）已按 design.md“CR 第 2 轮修复”处理并补 4 类回归用例。
- Codex 针对性复验（经用户同意，两轮之外一次）：M-04 通过并关闭，无阻塞项。Codex 以内存桩 + PGlite 重放 `[1,2,3,3]`、并发同序号、成功后迟到、认领中断补投、在途不补投、3 次上限等场景；集成测试与真实 Redis/BullMQ 由 Claude 侧运行（见上）。

### 后续事项

- 首次轮询（仍在执行写回）与流式刷写并发的 PostgreSQL 锁顺序回归测试（Codex 第 2 轮后续事项 2）：锁顺序已统一为先 Run 后调用，缺实际并发测试。去处：本目录后续补测。
- F-01（Codex 复验后续事项）：取消发送成功但 `invocation.cancel_sent` 延迟落库超过 2 分钟时，恢复器可能补投下一序号再发一次（不突破 3 次上限、不重复同一序号）。建议增加持久化的取消完成标记并纳入发送认领条件。
- F-02（Codex 复验后续事项）：迁移前若已有在途取消 Outbox（序号 ≥ 2），`cancel_attempt` 默认 0 会使补投持续 skipped。远程取消是本目录新增功能，尚未部署过，不存在这类存量数据；若曾部署过本分支中间版本，升级前需检查在途取消记录。
- 真实联调（2026-12-26，已运行）：本地 pnpm dev + 示例服务（mock，图片 20 秒，开启签名回调与进度片段），新注册私有图片 Agent（异步、取消地址、允许流式片段），未调用千问。
  - 任务 A：受理后 2 秒内收到 running 与第 1 条片段并展示；20.7 秒收到 succeeded 回调，立即查询确认，21.8 秒 Run SUCCEEDED（产物入库约 1 秒），Inbox 4 条全部 PROCESSED，claimed_outcome=SUCCEEDED。
  - 任务 B：6.56 秒用户取消 → 6.60 秒 invocation.cancel_sent（cancel_attempt=1）→ 6.63 秒 Run CANCELLED、冻结释放；随后到达的 cancelled 回调因调用已收口记为 IGNORED 观测。
  - 积分：A 冻结 100 待验收，B 的 100 已退回。日志中没有回调密钥明文。
  - 观察：契约测试期间示例服务对测试调用发出的回调被平台以 401 拒绝（测试调用不是正式调用），示例服务记录 webhook dropped 后停止重投，不影响测试结果。
