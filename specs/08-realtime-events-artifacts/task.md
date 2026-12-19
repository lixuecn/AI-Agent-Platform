# 08 实时执行事件、日志与产物交付 — 任务

前置目录：[07-job-execution](../07-job-execution/task.md)（全部完成）。

- [ ] TASK-001 SSE 端点（鉴权、补齐、实时接续、心跳、连接上限、快照回退）
  - 关联：REQ-001；DES-001
  - 前置依赖：[07 TASK-003](../07-job-execution/task.md)、[07 TASK-007](../07-job-execution/task.md)
  - 验证：`sse.int-spec.ts`。
- [ ] TASK-002 Run 快照接口
  - 关联：REQ-002；DES-002
  - 前置依赖：[07 TASK-007](../07-job-execution/task.md)（可与 TASK-001 并行）
  - 验证：`snapshot.int-spec.ts`。
- [ ] TASK-003 产物列表与授权下载接口
  - 关联：REQ-004.01、REQ-004.02；DES-004
  - 前置依赖：[07 TASK-006](../07-job-execution/task.md)（可与 TASK-001 并行）
  - 验证：`artifacts.int-spec.ts`。
- [ ] TASK-004 前端事件订阅、执行详情、日志、输出、产物预览
  - 关联：REQ-003、REQ-004.03；DES-003、DES-004
  - 前置依赖：TASK-001、TASK-002、TASK-003
  - 验证：`run-reducer.spec.ts`；`e2e/run-live.spec.ts`、`e2e/artifacts.spec.ts`。
- [ ] TASK-005 事件保留清理任务
  - 关联：REQ-005；DES-005
  - 前置依赖：[07 TASK-003](../07-job-execution/task.md)
  - 验证：`cleanup-run-events.int-spec.ts`。
