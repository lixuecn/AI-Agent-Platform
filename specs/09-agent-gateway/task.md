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
