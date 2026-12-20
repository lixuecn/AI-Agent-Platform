# 15 跨服务固定工作流模板 — 任务

前置目录：[13](../13-job-dispatch/task.md)、[14](../14-realtime-artifacts/task.md)。

- [ ] TASK-001 工作流定义 Schema 与结构校验器
  - 关联：REQ-001；DES-001
  - 前置依赖：[13 TASK-002](../13-job-dispatch/task.md)（`packages/orchestration` 骨架）
  - 验证：`workflow-validate.spec.ts`。
- [ ] TASK-002 存储、模板种子与查询接口
  - 关联：REQ-002；DES-002
  - 前置依赖：TASK-001；[07 TASK-001](../07-agent-registry/task.md)（能力字典）
  - 验证：`workflows.int-spec.ts`。
- [ ] TASK-003 DAG 编排器与 workflow-control 队列
  - 关联：REQ-004；DES-004
  - 前置依赖：TASK-001；[13 TASK-006](../13-job-dispatch/task.md)
  - 验证：`dag-engine.spec.ts`、`workflow-run.int-spec.ts`。
- [ ] TASK-004 模板报价与受理
  - 关联：REQ-003；DES-003
  - 前置依赖：TASK-002、TASK-003；[13 TASK-004](../13-job-dispatch/task.md)
  - 验证：`jobs-template.int-spec.ts`。
- [ ] TASK-005 工作流中心与只读运行图
  - 关联：REQ-005；DES-005
  - 前置依赖：TASK-004；[14 TASK-003](../14-realtime-artifacts/task.md)
  - 验证：`e2e/workflow-template.spec.ts`。
