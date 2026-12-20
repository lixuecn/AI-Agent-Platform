# 14 实时事件、日志与成果交付 — 任务

前置目录：[13](../13-job-dispatch/task.md)、[09](../09-agent-gateway/task.md)（TASK-004）。

- [ ] TASK-001 artifact-ingest 队列与节点推进
  - 关联：REQ-001；DES-001
  - 前置依赖：[13 TASK-006](../13-job-dispatch/task.md)；[09 TASK-004](../09-agent-gateway/task.md)
  - 验证：`artifact-ingest.int-spec.ts`。
- [ ] TASK-002 SSE 服务
  - 关联：REQ-002；DES-002
  - 前置依赖：[13 TASK-003](../13-job-dispatch/task.md)（可与 TASK-001 并行）
  - 验证：`sse.int-spec.ts`。
- [ ] TASK-003 详情页面实时化与日志
  - 关联：REQ-003、REQ-004；DES-003
  - 前置依赖：TASK-002；[13 TASK-009](../13-job-dispatch/task.md)
  - 验证：`e2e/run-realtime.spec.ts`。
- [ ] TASK-004 产物列表、预览与下载
  - 关联：REQ-005；DES-004
  - 前置依赖：TASK-001
  - 验证：`artifacts.int-spec.ts`、`e2e/artifacts.spec.ts`。
- [ ] TASK-005 事件保留清理
  - 关联：REQ-006；DES-005
  - 前置依赖：[13 TASK-003](../13-job-dispatch/task.md)
  - 验证：`events-retention.int-spec.ts`。
