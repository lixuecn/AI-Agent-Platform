# 09 Agent Gateway 与受控出站 — 任务

前置目录：[05](../05-agent-provider-service/task.md)、[07](../07-agent-registry/task.md)、[08](../08-agent-verification-credentials/task.md)。

- [ ] TASK-001 `packages/agent-gateway` 骨架与 SafeHttpClient
  - 关联：REQ-001；DES-001
  - 前置依赖：[01 TASK-002](../01-project-skeleton/task.md)
  - 验证：`ssrf.spec.ts`。
- [ ] TASK-002 统一结果、适配器与错误分类
  - 关联：REQ-002、REQ-003；DES-002
  - 前置依赖：TASK-001；[05 TASK-001](../05-agent-provider-service/task.md)；[08 TASK-001](../08-agent-verification-credentials/task.md)；适配器联调需 [05 TASK-004](../05-agent-provider-service/task.md)
  - 验证：`gateway.spec.ts`、`classify.spec.ts`、`adapters.int-spec.ts`。
- [ ] TASK-003 开发者接口测试与测试记录
  - 关联：REQ-004；DES-003
  - 前置依赖：TASK-002；[05 TASK-006](../05-agent-provider-service/task.md)；[07 TASK-005](../07-agent-registry/task.md)
  - 验证：`agent-test.int-spec.ts`、`e2e/developer-agent-test.spec.ts`。
- [ ] TASK-004 产物隔离下载
  - 关联：REQ-005；DES-004
  - 前置依赖：TASK-001
  - 验证：`artifact-download.spec.ts`。
