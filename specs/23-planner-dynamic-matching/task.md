# 23 AI Planner 与动态匹配（P1，语义匹配 P2） — 任务

前置目录：P0 全部完成（重点 [13](../13-job-dispatch/task.md)、[15](../15-workflow-orchestration/task.md)、[12](../12-market-matching/task.md)、[10](../10-service-governance/task.md)）；TASK-004 需 [21](../21-circuit-breaker-failover/task.md)。

- [ ] TASK-001 Planner 服务与计划 Schema
  - 关联：REQ-001、REQ-003；DES-001
  - 前置依赖：[15 TASK-001](../15-workflow-orchestration/task.md)；外部模式依赖 [09 TASK-002](../09-agent-gateway/task.md)
  - 验证：`planner.int-spec.ts`。
- [ ] TASK-002 计划转换与报价
  - 关联：REQ-002；DES-002
  - 前置依赖：TASK-001；[15 TASK-004](../15-workflow-orchestration/task.md)
  - 验证：`plan-quote.int-spec.ts`。
- [ ] TASK-003 智能拆解页面
  - 关联：REQ-004；DES-003
  - 前置依赖：TASK-002；[15 TASK-005](../15-workflow-orchestration/task.md)
  - 验证：`e2e/planner.spec.ts`。
- [ ] TASK-004 动态评分与推荐原因（P1）
  - 关联：REQ-005；DES-004
  - 前置依赖：[12 TASK-002](../12-market-matching/task.md)；[10 TASK-003](../10-service-governance/task.md)；[21 TASK-001](../21-circuit-breaker-failover/task.md)
  - 验证：`scoring.spec.ts`。
- [ ] TASK-005 语义匹配（P2）
  - 关联：REQ-006；DES-005
  - 前置依赖：TASK-004；向量依赖确认
  - 验证：`semantic-search.int-spec.ts`。
