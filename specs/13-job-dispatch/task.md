# 13 Jobs 任务大厅、报价与外部调用执行 — 任务

前置目录：[12](../12-market-matching/task.md)、[08](../08-agent-verification-credentials/task.md)、[09](../09-agent-gateway/task.md)、[10](../10-service-governance/task.md)、[11](../11-pricing-rewards/task.md)。

- [x] TASK-001 数据模型
  - 关联：REQ-001、REQ-002、REQ-004、REQ-011；DES-001
  - 前置依赖：[07 TASK-001](../07-agent-registry/task.md)；[11 TASK-001](../11-pricing-rewards/task.md)
  - 验证：`packages/database/test/jobs-runs.int-spec.ts`「TASK-001 数据约束」（2026-12-21，本机全量：typecheck/lint 通过，`pnpm test` 全部通过，E2E 41 passed，provider 46 passed；Codex 4 轮 CR，见「CR 记录」）。
- [x] TASK-002 状态机与转移函数
  - 关联：REQ-004；DES-002
  - 前置依赖：TASK-001
  - 验证：`packages/contracts/test/state-machines.spec.ts`「REQ-004 状态机」、`jobs-runs.int-spec.ts`「TASK-002 条件状态转移」「Run 终态处理」（2026-12-21，本机全量：typecheck/lint 通过，`pnpm test` 全部通过，E2E 41 passed，provider 46 passed；Codex 4 轮 CR，见「CR 记录」）。
- [x] TASK-003 事件写入与通知
  - 关联：REQ-011；DES-008
  - 前置依赖：TASK-001（可与 TASK-002 并行）
  - 验证：`jobs-runs.int-spec.ts`「TASK-003 事件序号与 Outbox」、`state-machines.spec.ts`「REQ-011 事件载荷」（2026-12-21，本机全量：typecheck/lint 通过，`pnpm test` 全部通过，E2E 41 passed，provider 46 passed；Codex 4 轮 CR，见「CR 记录」）。
- [x] TASK-004 报价、受理、附件、配额与重新执行
  - 关联：REQ-001、REQ-002、REQ-003、REQ-012、REQ-013；DES-003
  - 子任务：
    - [x] TASK-004.01 幂等拦截器与记录表
    - [x] TASK-004.02 附件上传、清理与签名读取
    - [x] TASK-004.03 报价（指定与自动匹配）
    - [x] TASK-004.04 确认受理事务与配额
    - [x] TASK-004.05 重新执行
  - 前置依赖：TASK-002、TASK-003；[12 TASK-002](../12-market-matching/task.md)；[11 TASK-002](../11-pricing-rewards/task.md)
  - 验证：`apps/api/test/jobs-api.int-spec.ts`「REQ-001 报价」「REQ-002 确认与受理」「REQ-012 配额」「REQ-013 重新执行」「REQ-003 附件」、`packages/agent-runtime/test/attachment-url.spec.ts`（2026-12-21，本机全量：typecheck/lint 通过，`pnpm test` 全部通过，E2E 41 passed，provider 46 passed；Codex 4 轮 CR，见「CR 记录」）。幂等改为受理事务内 `INSERT … ON CONFLICT`（design.md 差异 4），不设拦截器。
- [x] TASK-005 Outbox 派发器与 PRD 队列名
  - 关联：REQ-005；DES-004
  - 前置依赖：TASK-001
  - 验证：`apps/worker/test/outbox.int-spec.ts`「REQ-005 Outbox 派发」「完整链路」（2026-12-21，本机全量：typecheck/lint 通过，`pnpm test` 全部通过，E2E 41 passed，provider 46 passed；Codex 4 轮 CR，见「CR 记录」）。
- [x] TASK-006 dispatch Worker（租约、调用、同步结果、错误与重试）
  - 关联：REQ-006、REQ-008；DES-005
  - 前置依赖：TASK-002、TASK-003、TASK-005；[09 TASK-002](../09-agent-gateway/task.md)；[10 TASK-002](../10-service-governance/task.md)
  - 验证：`apps/worker/test/execution.int-spec.ts`「REQ-006 同步调用」「REQ-006.01 并发租约与 fencing」、`execution-cr.int-spec.ts`（2026-12-21，本机全量：typecheck/lint 通过，`pnpm test` 全部通过，E2E 41 passed，provider 46 passed；Codex 4 轮 CR，见「CR 记录」）。已知遗留：R4-03（见「CR 记录」第 4 轮）。
- [x] TASK-007 status Worker（异步轮询）
  - 关联：REQ-007；DES-006
  - 前置依赖：TASK-006
  - 验证：`execution.int-spec.ts`「REQ-007 异步轮询」、`execution-cr.int-spec.ts`「异步轮询写回 fencing」（2026-12-21，本机全量：typecheck/lint 通过，`pnpm test` 全部通过，E2E 41 passed，provider 46 passed；Codex 4 轮 CR，见「CR 记录」）。
- [x] TASK-008 取消与恢复核对
  - 关联：REQ-009、REQ-010；DES-007
  - 前置依赖：TASK-007
  - 验证：`execution.int-spec.ts`「REQ-009 取消」「REQ-010 恢复」、`execution-cr.int-spec.ts`「第 3 轮」「第 4 轮」、`jobs-api.int-spec.ts`「REQ-009 取消」（2026-12-21，本机全量：typecheck/lint 通过，`pnpm test` 全部通过，E2E 41 passed，provider 46 passed；Codex 4 轮 CR，见「CR 记录」）。
- [x] TASK-009 查询接口与页面（我的任务、发布任务与报价确认、任务详情基础版）
  - 关联：REQ-014；DES-009
  - 前置依赖：TASK-004、TASK-008（接口契约确定后前端可并行）
  - 验证：`jobs-api.int-spec.ts`「REQ-014 查询」、`apps/web/test/job-status-tag.spec.ts`、`apps/web/e2e/jobs.spec.ts`（AT-12 两条）（2026-12-21，本机全量：typecheck/lint 通过，`pnpm test` 全部通过，E2E 41 passed，provider 46 passed；Codex 4 轮 CR，见「CR 记录」）。

## CR 记录

- 第 1 轮（Codex）：结果不明跨尝试保留、条件认领与退避、同键重放稳定与租约分离、异步写回 fencing、API 三项，已修复，回归用例见 `apps/worker/test/execution-cr.int-spec.ts`、`apps/api/test/jobs-api.int-spec.ts`（带「CR」）。
- 第 2 轮（Codex，2026-12-21）：结论不通过（Codex 在只读沙箱中无法运行集成测试与 E2E，结论来自读代码）。逐条核实后处理如下：
  - 已修复：B-01 取消释放可能已执行的冻结；I-01 退避 1 秒提前窗口；I-02 晚到心跳缩短异步占用；I-03 结果不明立即释放占用；I-04 附件签发锚点与过期重放；I-05 凭据告警未消费；S-01 重新执行无幂等键。设计见 design.md「与原设计的差异」12–18，回归用例见 `execution-cr.int-spec.ts`「第 2 轮」、`leases.int-spec.ts`、`jobs-api.int-spec.ts`（S-01）。
  - 不修复 I-06（有产物时节点先置 SUCCEEDED）：分阶段交付，产物入库后再置成功由 14 接管（design.md「分阶段交付」、REQ-006.03 已指向 14）；13 阶段无产物下载能力，等待入库会让含产物的任务永远停在执行中。
  - 不修复 S-02（首次派发与取消竞争可能遗留 PREPARED 调用）：SENT 认领在 Run 行锁内检查取消，不会外发；遗留的 PREPARED 调用由 `cancelRun` 统一转 CANCELLED，不影响资金与状态。
  - 暂缓 S-03（E2E 未覆盖执行期间关闭浏览器、缺受理 P95 性能证据）：本机无压测环境，受理 P95 由 [19 REQ-008 性能基线](../19-deployment-delivery/requirements.md) 统一验收。
  - 修复后本机全量验证（2026-12-21）：`pnpm typecheck`、`pnpm lint` 通过；`pnpm test` 全部通过（api 257、worker 39、database 129、service-governance 22、gateway 95、tools 136、contracts 71、web 42、agent-runtime 13+8 skipped）；`pnpm test:e2e` 40 passed；`pnpm test:provider` 46 passed。
  - 状态：已达 2 轮 CR 上限，第 2 轮修复尚未经 Codex 复验；用户决定追加复验。
- 第 3 轮（Codex 复验，2026-12-21，用户追加）：不通过。B-01、I-01、I-02、I-05 确认修复；I-03、I-04、S-01 部分修复；I-06 理由成立；S-02 理由不成立；S-03 部分成立。用户决定按方案修复后再复验。处理如下：
  - 已修复：N-01 取消函数统一保护；N-02 可能已执行时退避与崩溃重放保留占用（`takeoverLease` 原子接管）；N-03 安全过期按 `remote_end_at`；N-04 重新执行认领、报价、响应同事务提交；N-05 结果待核对的展示与配额；N-06 持久化附件实际签发时刻；N-07 心跳单个在途续期；N-08 前端重新报价沿用幂等键；恢复器批处理排序与过滤；S-02 首次调用记录在 Run 锁内创建；S-03 新增“执行期间关闭页面”E2E（受理 P95 仍由 19 统一验收）。设计见 design.md「与原设计的差异」第 9、15、18–24 条；迁移 `20261222090000_invocation_remote_end`、`20261222091000_attachments_signed_at`。
  - 回归用例：`apps/worker/test/execution-cr.int-spec.ts`「第 3 轮」（N-01、N-02 并发 1 占用与安全过期、接管后中断、N-03、S-02、N-06）；`execution.int-spec.ts` 中原先断言“重试期间释放占用”的两条改为保留与接管；`packages/service-governance/test/leases.int-spec.ts`；`apps/api/test/jobs-api.int-spec.ts`（N-04 并发同键、失败不留记录、受理后重放；N-05 展示与配额）；`apps/web/test/job-status-tag.spec.ts`；`apps/web/e2e/jobs.spec.ts`（S-03）。
  - 修复后本机全量验证（2026-12-21）：`pnpm typecheck`、`pnpm lint` 通过；`pnpm test` 全部通过（api 259、worker 45、database 129、service-governance 22、agent-gateway 95、tools 136、contracts 71、web 44、agent-runtime 13+8 skipped）；`pnpm test:e2e` 41 passed；`pnpm test:provider` 46 passed。
  - 状态：已送 Codex 第 4 轮复验。
- 第 4 轮（Codex 复验，2026-12-21，用户追加，约定为最后一轮）：不通过，无阻塞项；4 项重要、3 项建议。N-01、N-05、N-06、N-07、N-08、S-02 判定通过；N-02、N-03、N-04、S-03、批处理饥饿部分通过。处理如下：
  - 已修复：R4-01 恢复器旧批次回退新 token（`alignRetryToken` 原子条件）；R4-02 SQL 三值逻辑漏掉孤立占用、非 UUID 的 invocationId；R4-04 计算期间同键已完成时重放首次结果、旧版本“处理中”记录兼容；R4-05 对齐补投用稳定去重键；R4-06 释放失败不计为成功；R4-07 E2E 在页面全部关闭期间由数据库确认任务到达 REVIEWING。设计见 design.md「与原设计的差异」第 25–27 条。回归用例：`execution-cr.int-spec.ts`「第 4 轮」、`jobs-api.int-spec.ts`（R4-04 遗留记录）、`apps/web/e2e/jobs.spec.ts`。
  - 未修复 R4-03（SENT 提交后、实际外发前 Worker 长时间暂停，失去租约后仍可能发出请求；远端最晚结束时刻在 SENT 前计算）：数据库 fencing 已保证旧 Worker 无法写回，资金与状态不受影响；风险在于假设长暂停下对不支持幂等的服务可能超出并发上限或迟到外发。修复需要在网关真正建立请求前做最终发送资格检查、失去所有权时中止请求，并给“认领到外发”设时间窗，涉及 09 网关接口，改动面较大，留作后续独立任务。
  - 仍缺的测试证据（Codex 建议项）：治理层 `takeoverLease` 的直接专项用例、恢复器超过 200 条积压、重新报价事务内部故障注入、计算期间同键完成的确定性并发、N-07/N-08 的直接用例、实际调用在途（SENT/ACCEPTED）时关闭页面。
  - 修复后本机全量验证（2026-12-21）：`pnpm typecheck`、`pnpm lint` 通过；`pnpm test` 全部通过（api 260、worker 47、database 129、service-governance 22、agent-gateway 95、tools 136、contracts 71、web 44、agent-runtime 13+8 skipped）；`pnpm test:e2e` 41 passed；`pnpm test:provider` 46 passed。
  - 状态：用户决定以 R4-03 为已知遗留勾选完成（2026-12-21）。第 4 轮修复未再经 Codex 复验，证据为本机全量测试。

## 后续事项（来自其他目录）

- [ ] **取消后迟到的正文（临时假设，待产品确认后关闭）**。当前实现（b70232e）：Run 快照只返回 SUCCEEDED 节点的正文；RESULT_AFTER_CANCEL、服务方报告失败、产物入库被拒（ARTIFACT_REJECTED）、结果不明以及入库中节点的正文都留在数据库、接口返回 null；取消前已成功的子节点仍可查看。这是 2026-12-24 用户同意的保守临时假设：PRD FR-14 只规定未交付不收费，用户能否阅读未交付正文、取消后的责任与收费边界（本目录待确认项）尚未确认，确认后再关闭。回归：`delivery.int-spec.ts`（迟到正文、失败、入库被拒、结果不明各一例）。来源为 [18](../18-admin-console/task.md) 的后续事项，19 CR A-I03 指出缺少需求依据。

## 长任务支持（2026-12-25）

- [x] LT-13 执行期限放宽到 24 小时、轮询按期限停止（设计见 [design.md](design.md#长任务支持2026-12-25用户决定)）
  - 验证：worker 用例（超过 200 次查询但未到期继续轮询、到期转结果不明）；api `jobs-api.int-spec.ts`（单节点期限按版本超时，不截断到 30 分钟）。
  - 完成证据：worker `agent-test-poll.int-spec.ts`「13 长任务支持」（第 251 次查询仍为 running，执行期限按版本 3600 秒）；原有 `execution.int-spec.ts`「超过执行期限 → UNKNOWN_OUTCOME」继续通过。2026-12-25 本机：`pnpm typecheck` 17/17、`pnpm lint` 17/17 通过；`pnpm test` 中 contracts 72、database 129、workflow-engine 20、agent-runtime 17+8 skipped、web 102、tools 136、agent-gateway 100、service-governance 22、worker 153 全部通过；api 399/405，失败的 6 项单独复跑后通过（见下）。
- [ ] **到期远程取消（P1，后续）**。到期或用户取消时调用服务方的取消地址（PRD §8 `POST .../cancel`），目前只停止核对并转结果不明。
- [ ] **状态查询跨越执行期限（来自 09 长任务 CR S-01）**。`status.ts` 只在查询前检查期限，单次查询固定 30 秒超时，期限前发出、期限后返回的成功会进入 `completeSuccess`。需确定口径：迟到成功是否接收（PRD §8.7 未明确），若不接收则查询超时截到剩余期限并在返回后复核期限、转 UNKNOWN_OUTCOME。原有行为，本次未改。
