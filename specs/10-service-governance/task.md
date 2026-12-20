# 10 服务治理：健康探测、并发租约与服务指标 — 任务

前置目录：[07](../07-agent-registry/task.md)、[09](../09-agent-gateway/task.md)。

- [ ] TASK-001 `packages/service-governance` 骨架与健康探测
  - 关联：REQ-001；DES-001
  - 前置依赖：[07 TASK-004](../07-agent-registry/task.md)；[09 TASK-001](../09-agent-gateway/task.md)
  - 验证：`health-evaluate.spec.ts`、`agent-health.int-spec.ts`。
- [ ] TASK-002 并发租约与 fencing
  - 关联：REQ-002；DES-002
  - 前置依赖：[07 TASK-001](../07-agent-registry/task.md)（可与 TASK-001 并行）
  - 验证：`leases.int-spec.ts`。
- [ ] TASK-003 服务指标聚合
  - 关联：REQ-003；DES-003
  - 前置依赖：[13 TASK-001](../13-job-dispatch/task.md)（agent_invocations 表）
  - 验证：`metrics-rollup.int-spec.ts`。
- [ ] TASK-004 开发者监控接口与页面
  - 关联：REQ-004；DES-004
  - 前置依赖：TASK-001、TASK-003
  - 验证：`governance-api.int-spec.ts`、`e2e/developer-monitor.spec.ts`。
