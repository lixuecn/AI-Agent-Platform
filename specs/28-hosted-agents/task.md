# 28 平台托管 Agent：Runtime、模型网关与管理（P2） — 任务

前置目录：P0 全部完成；[04](../04-tool-registry/task.md)（已完成）、[07](../07-agent-registry/task.md)。

- [ ] TASK-001 Model Gateway 与模拟/OpenAI 兼容适配器
  - 关联：REQ-001；DES-001
  - 前置依赖：[03 TASK-003](../03-credits/task.md)
  - 验证：`model-gateway.spec.ts`。
- [ ] TASK-002 模型凭据（平台 Key 与 BYOK）
  - 关联：REQ-002；DES-002
  - 前置依赖：[08 TASK-001](../08-agent-verification-credentials/task.md)
  - 验证：`model-credentials.int-spec.ts`。
- [ ] TASK-003 Runtime 执行循环
  - 关联：REQ-003；DES-003
  - 前置依赖：TASK-001；[04 TASK-002](../04-tool-registry/task.md)
  - 验证：`executor.spec.ts`。
- [ ] TASK-004 internal 协议适配器与用量归属
  - 关联：REQ-004；DES-004
  - 前置依赖：TASK-002、TASK-003；[09 TASK-002](../09-agent-gateway/task.md)；[13 TASK-006](../13-job-dispatch/task.md)
  - 验证：`internal-adapter.int-spec.ts`。
- [ ] TASK-005 internal 类型、运行配置与审核
  - 关联：REQ-005、REQ-007；DES-005
  - 前置依赖：[07 TASK-003](../07-agent-registry/task.md)；TASK-001
  - 验证：`internal-agent.int-spec.ts`。
- [ ] TASK-006 测试运行
  - 关联：REQ-006；DES-006
  - 前置依赖：TASK-005；TASK-003
  - 验证：`internal-test.int-spec.ts`。
- [ ] TASK-007 注册向导与配置页面
  - 关联：REQ-008；DES-007
  - 前置依赖：TASK-005、TASK-006；TASK-004
  - 验证：`e2e/internal-agent.spec.ts`。
