# 21 市场增强：收藏、语义检索与智能路由（P1） — 任务

前置目录：[11](../11-agent-market-matching/task.md)、[18](../18-knowledge-base/task.md)（TASK-001、TASK-002）。

- [ ] TASK-001 收藏
  - 关联：REQ-001；DES-001
  - 前置依赖：[11 TASK-001](../11-agent-market-matching/task.md)
  - 验证：`favorites.int-spec.ts`、`e2e/favorites.spec.ts`。
- [ ] TASK-002 Agent 语义索引与混合搜索
  - 关联：REQ-002；DES-002
  - 前置依赖：[18 TASK-002](../18-knowledge-base/task.md)（可与 TASK-001 并行）
  - 验证：`agent-embed.int-spec.ts`。
- [ ] TASK-003 智能路由综合排序
  - 关联：REQ-003；DES-003
  - 前置依赖：TASK-002
  - 验证：`scoring.spec.ts`、`matching.int-spec.ts`。
