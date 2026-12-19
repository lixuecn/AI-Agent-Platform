# 09 多 Agent 预置工作流 — 任务

前置目录：[07](../07-job-execution/task.md)、[08](../08-realtime-events-artifacts/task.md)（全部完成）；[06 TASK-006](../06-agent-management/task.md)（内置 Agent）。

- [ ] TASK-001 工作流 schema、映射与结构校验器
  - 关联：REQ-001；DES-001
  - 前置依赖：[01 TASK-002](../01-project-skeleton/task.md)
  - 验证：`validate.spec.ts`。
- [ ] TASK-002 数据模型、模板种子、查询接口
  - 关联：REQ-002；DES-002
  - 前置依赖：TASK-001；[06 TASK-006](../06-agent-management/task.md)
  - 验证：`workflows.int-spec.ts`、`seed.int-spec.ts`。
- [ ] TASK-003 图编译、执行器与检查点
  - 关联：REQ-004；DES-003
  - 前置依赖：TASK-001；[05 TASK-004](../05-agent-runtime/task.md)（可与 TASK-002 并行）
  - 验证：`mapping.spec.ts`、`executor.int-spec.ts`。
- [ ] TASK-004 抽取 RunLifecycle、工作流任务创建与 workflow-jobs 处理器
  - 关联：REQ-003；DES-004
  - 前置依赖：TASK-002、TASK-003；[07 TASK-006](../07-job-execution/task.md)
  - 验证：`workflow-job.int-spec.ts`；07 Worker 集成测试回归通过。
- [ ] TASK-005 工作流中心与只读运行图
  - 关联：REQ-005；DES-005
  - 前置依赖：TASK-002、TASK-004；[08 TASK-004](../08-realtime-events-artifacts/task.md)
  - 验证：`e2e/workflow-run.spec.ts`。
