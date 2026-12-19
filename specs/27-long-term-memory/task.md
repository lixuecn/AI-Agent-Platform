# 27 长期记忆（P2） — 任务

前置目录：[10](../10-acceptance-reviews/task.md)、[18](../18-knowledge-base/task.md)（TASK-001、TASK-002）。

- [ ] TASK-001 数据模型与 Agent 配置字段
  - 关联：REQ-001、REQ-003；DES-001
  - 前置依赖：[18 TASK-001](../18-knowledge-base/task.md)
  - 验证：`memory-constraints.int-spec.ts`。
- [ ] TASK-002 记忆提取、敏感过滤与写入
  - 关联：REQ-002.01；DES-002
  - 前置依赖：TASK-001；[18 TASK-002](../18-knowledge-base/task.md)
  - 验证：`sensitive-filter.spec.ts`、`memory-extract.int-spec.ts`。
- [ ] TASK-003 运行时检索注入
  - 关联：REQ-002.02；DES-003
  - 前置依赖：TASK-001（可与 TASK-002 并行）
  - 验证：`memory-retrieval.int-spec.ts`。
- [ ] TASK-004 管理接口、过期清理与页面
  - 关联：REQ-001、REQ-003；DES-004
  - 前置依赖：TASK-002、TASK-003
  - 验证：`memory-api.int-spec.ts`、`cleanup-memories.int-spec.ts`、`e2e/memory.spec.ts`。
