# 24 外部 Agent 接入（P2） — 任务

前置目录：P0、P1 全部完成，尤其 [15](../15-workflow-editor/task.md)（暂停/恢复）、[19](../19-mcp-tools/task.md)（safe-fetch）。

- [ ] TASK-001 数据模型与凭据加密
  - 关联：REQ-001、REQ-002；DES-001
  - 前置依赖：[06 TASK-001](../06-agent-management/task.md)
  - 验证：`external-constraints.int-spec.ts`、`credentials.spec.ts`。
- [ ] TASK-002 注册、审核分支与健康检查
  - 关联：REQ-001、REQ-002；DES-002
  - 前置依赖：TASK-001；[19 TASK-002](../19-mcp-tools/task.md)
  - 验证：`external-register.int-spec.ts`、`external-health.int-spec.ts`。
- [ ] TASK-003 适配层与回调
  - 关联：REQ-003、REQ-004；DES-003
  - 前置依赖：TASK-002；[15 TASK-004](../15-workflow-editor/task.md)
  - 验证：`external-executor.int-spec.ts`。
- [ ] TASK-004 前端
  - 关联：REQ-001、REQ-005；DES-004
  - 前置依赖：TASK-003
  - 验证：`e2e/external-agent.spec.ts`。
