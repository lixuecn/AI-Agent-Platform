# 11 Agent 市场与自动匹配 — 任务

前置目录：[06](../06-agent-management/task.md)、[07](../07-job-execution/task.md)、[10](../10-acceptance-reviews/task.md)（TASK-004、TASK-005）。

- [ ] TASK-001 市场列表、在线状态、冗余参考积分列
  - 关联：REQ-001、REQ-002；DES-001
  - 前置依赖：[06 TASK-004](../06-agent-management/task.md)；[10 TASK-005](../10-acceptance-reviews/task.md)
  - 验证：`market.int-spec.ts`、`agent-health.int-spec.ts`。
- [ ] TASK-002 详情接口与使用示例字段
  - 关联：REQ-003；DES-002
  - 前置依赖：TASK-001；[10 TASK-004](../10-acceptance-reviews/task.md)
  - 验证：`market-detail.int-spec.ts`；06 `agents-schema.spec.ts` 回归。
- [ ] TASK-003 自动匹配服务与 auto 执行方式
  - 关联：REQ-004.01、REQ-004.02；DES-003
  - 前置依赖：TASK-001；[07 TASK-004](../07-job-execution/task.md)
  - 验证：`matching.spec.ts`、`matching.int-spec.ts`、`jobs-auto.int-spec.ts`。
- [ ] TASK-004 首页热门接口
  - 关联：REQ-005；DES-004
  - 前置依赖：TASK-001（可与 TASK-002、TASK-003 并行）
  - 验证：`featured.int-spec.ts`。
- [ ] TASK-005 市场页、详情页、首页、发布任务页自动匹配
  - 关联：REQ-003.04、REQ-004.03、REQ-005、REQ-006；DES-004、DES-005
  - 前置依赖：TASK-002、TASK-003、TASK-004
  - 验证：`e2e/market.spec.ts`。
