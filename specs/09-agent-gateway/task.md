# 09 Agent Gateway 与受控出站 — 任务

前置目录：[05](../05-agent-provider-service/task.md)、[07](../07-agent-registry/task.md)、[08](../08-agent-verification-credentials/task.md)。

- [x] TASK-001 `packages/agent-gateway` 骨架与 SafeHttpClient
  - 关联：REQ-001；DES-001
  - 前置依赖：[01 TASK-002](../01-project-skeleton/task.md)
  - 验证：`ssrf.spec.ts`。
  - 结果：
    - 新增包骨架与 `src/transport/*`；08 的 HTTP 归属探测改用 SafeHttpClient（`apps/api/src/gateway/gateway.module.ts`、`verification/ownership-probe.ts`）。
    - `ssrf.spec.ts` 39 项通过，`ownership-probe.spec.ts` 4 项通过。
- [x] TASK-002 统一结果、适配器与错误分类
  - 关联：REQ-002、REQ-003；DES-002
  - 前置依赖：TASK-001；[05 TASK-001](../05-agent-provider-service/task.md)；[08 TASK-001](../08-agent-verification-credentials/task.md)；适配器联调需 [05 TASK-004](../05-agent-provider-service/task.md)
  - 验证：`gateway.spec.ts`（分类用例合并在此，没有单独的 `classify.spec.ts`）、`adapters.int-spec.ts`。
  - 结果：
    - `gateway.spec.ts` 32 项、`adapters.int-spec.ts` 6 项、contracts `schema-guard.spec.ts` 10 项、api `schema-compile.spec.ts` 4 项通过。
    - 调用记录持久化与 Worker 接入属于 13，不在本目录。
- [x] TASK-003 开发者接口测试与测试记录
  - 关联：REQ-004；DES-003
  - 前置依赖：TASK-002；[05 TASK-006](../05-agent-provider-service/task.md)；[07 TASK-005](../07-agent-registry/task.md)
  - 验证：`agent-test.int-spec.ts`、`e2e/developer-agent-test.spec.ts`。
  - 结果：
    - `interface-test.int-spec.ts` 12 项、api `agent-test.int-spec.ts` 10 项、database `credentials.int-spec.ts` 15 项、E2E 2 项通过。
    - 页面为设置页的「测试」标签页（与原设计的独立路由不同，见 design 差异 4）。
- [x] TASK-004 产物隔离下载
  - 关联：REQ-005；DES-004
  - 前置依赖：TASK-001
  - 验证：`artifact-download.spec.ts`。
  - 结果：`artifact-download.spec.ts` 6 项通过。产物存储由 14 接入。

## CR 记录

- **第 1 轮（Codex，11 项）**：全部确认并修复。
  1. 凭据替换后复用旧测试；
  2. UUID 大小写绕过锁与限流；
  3. 总时限不约束实际调用；
  4. 键名未脱敏；
  5. DNS 不受时限与取消约束；
  6. 写入期间断连被判为未发送；
  7. Schema 正则 ReDoS；
  8. 429/503 把 retryable 当作未受理证据；
  9. 图片声明为 file 绕过解码；
  10. 冲突输入不合 Schema；
  11. legacy 被标为 live。
- **第 2 轮（Codex 回归，7 项）**：全部确认并修复。
  1. 审核期间换凭据仍可发布：审批时复核；
  2. 多项式回溯：运行时 vm 时限；
  3. 锁检查与落库之间的竞争：startedAt 加行锁拒绝过期写入；
  4. 自引用 Schema 栈溢出：运行时捕获，07 注册时拒绝；
  5. 固定次数分组被误拒：放宽规则；
  6. 对象枚举的等价值被当作冲突输入：改用 JSON 语义比较；
  7. 409 未校验错误结构。
  - 修复时另发现并修复一处：自定义正则引擎缺少 `toString`，导致 Ajv 串用正则（已加回归测试）。
- 已达 CR 上限（2 轮），回归由全量测试覆盖：`pnpm test`、`pnpm test:e2e`（35 项）、`pnpm test:provider`（46 项）全部通过。

## 长任务支持（2026-12-25）

- [x] LT-09 接口测试拆成协议测试与后台端到端（设计见 [design.md](design.md#长任务支持2026-12-25用户决定)）
  - 验证：
    - `interface-test.int-spec.ts`：慢任务协议测试通过且端到端为 pending；15 秒内完成的直接出结果；状态响应非法时失败。
    - worker 端到端用例：成功、输出不合法、服务方失败、超过截止时间、凭据替换、被新测试取代、重复投递只查询一次、恢复器补投。
    - api `agent-test.int-spec.ts`：写入 PENDING 记录与 Outbox；端到端进行中不能提交审核。
    - web `TestPanel` 用例：pending 状态显示。
    - 真实服务：ImageGeneration（qwen-image-3.0）接口测试通过。
  - 完成证据：gateway `interface-test-long.int-spec.ts` 4 项、`interface-test.int-spec.ts` 12 项；worker `agent-test-poll.int-spec.ts` 9 项（退避与重复投递、成功、输出不合法、服务方失败、5xx 重试、截止、排期不晚于截止、凭据更换与撤销、被新测试取代、恢复器补投）；api `agent-test.int-spec.ts`「09 长任务支持」2 项；web `test-panel.spec.tsx` 2 项。真实服务：本机 ImageGeneration（qwen-plus 改写 + qwen-image-3.0 出图，超时 300 秒）契约测试，协议测试 15.3 秒返回（端到端 PENDING，其余 10 项通过），后台端到端 83.7 秒到终态，12 项全部通过，提交前置条件清空。2026-12-25 本机：`pnpm typecheck` 17/17、`pnpm lint` 17/17 通过；`pnpm test` 中 contracts 72、database 129、workflow-engine 20、agent-runtime 17+8 skipped、web 102、tools 136、agent-gateway 100、service-governance 22、worker 153 全部通过；api 399/405，失败的 6 项单独复跑后通过（见下）。

### 长任务支持 CR 记录

- 第 1 轮（Codex，2026-12-25）：不通过，1 严重、4 重要、3 建议，全部核实成立并修复：
  - S-01 截止时间之后返回的成功仍可通过：Worker 查询超时截到剩余期限；写回事务内复核绝对截止时间，迟到的成功改判“未在 N 秒内到达终态”。回归：`agent-test-poll.int-spec.ts`「CR S-01」2 例。正式派发 `status.ts` 的同类“查询前检查”是 13 原有行为，记为 13 后续事项，本次不改。
  - I-01 查询期间凭据更换或新测试落库仍写回通过：写回事务锁 Agent 行，复核同模式更新测试与当前凭据版本。回归：「CR I-01」2 例。
  - I-02 15 秒窗口没限制状态查询：每次查询组合窗口截止信号；窗口用尽且已观察到合法状态时直接转后台，窗口中止的查询不判失败。回归：`interface-test-long.int-spec.ts`「CR I-02」。
  - I-03 首次排期可能晚于截止：新增共用 `e2eDelayMs`（不晚于截止前 1 秒，期限耗尽返回 null），API 首次排期与 Worker 后续排期都用它；协议测试结束时期限已耗尽直接判端到端失败。回归：「CR I-03」单元用例与 Worker 排期用例。
  - I-04 服务方回显凭据时快照会明文保存：`externalTaskId` 含平台凭据时状态项判失败、不转后台。回归：「CR I-04」。
  - A-01 `approve()` 显式拒绝 PENDING；回归：`registry-lifecycle.int-spec.ts`「CR A-01」与提交前置条件 PENDING 用例。
  - A-02 前端按等待记录 ID 集合判断结束并刷新 Agent 详情。
  - A-03 24 小时有效期改从 `completedAt ?? createdAt` 算；回归：`agent-test.int-spec.ts` 慢任务用例。
  - 反向验证：去掉 Worker 写回复核与查询超时截断后「CR S-01」「CR I-01」共 3 例失败，恢复后 14/14 通过。
  - 修复后本机验证（2026-12-25）：`pnpm typecheck` 17/17、`pnpm lint` 17/17；`pnpm test` 全部通过（contracts 72、database 129、agent-runtime 17+8 skipped、workflow-engine 20、web 102、tools 136、agent-gateway 103、service-governance 22、worker 157、api 406），运行时临时注释本机 `.env` 的两个联调开关，跑完恢复并重启 `pnpm dev`。真实服务复测：协议测试 15.2 秒返回，端到端 118.1 秒通过（旧规则下会撞 120 秒上限），提交前置条件清空。
- 第 2 轮（Codex 复验，2026-12-25）：**通过**。8 项全部判定已修复，无阻塞；Codex 用内存模拟执行源码边界检查 22/22 通过，集成测试未独立复跑（沙箱限制），本机全量测试结果见上。
  - 后续事项（不阻塞）：
    - [ ] F-01 凭据撤销与端到端写回的并发边界：撤销路径锁凭据行，Worker 写回时 `liveCredentialVersion` 为普通读取，撤销恰好在读取后、写回前提交时测试仍可能写成通过（发布环节另有当前凭据复核，未发现绕过发布的路径；未复现）。建议统一锁策略并补真实数据库并发测试。
    - [ ] F-02 排期余量与实际投递时间：`e2eDelayMs` 预留 1 秒，但 BullMQ 延迟从 Outbox 实际入队时算，Outbox 积压超过 1 秒可能错过截止前最后一次查询。建议按绝对计划时间折算入队延迟。
    - F-03 正式派发跨截止时间：见 [13 后续事项](../13-job-dispatch/task.md)。
