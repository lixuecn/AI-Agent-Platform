# 12 Agent 市场与规则匹配 — 任务

前置目录：[07](../07-agent-registry/task.md)、[10](../10-service-governance/task.md)、[11](../11-pricing-rewards/task.md)（TASK-001）。

- [ ] TASK-001 市场查询、详情与热门接口
  - 关联：REQ-001、REQ-002、REQ-004.01；DES-001
  - 前置依赖：[07 TASK-004](../07-agent-registry/task.md)；[10 TASK-001](../10-service-governance/task.md)；[11 TASK-001](../11-pricing-rewards/task.md)
  - 验证：`marketplace.int-spec.ts`。
- [ ] TASK-002 规则匹配服务
  - 关联：REQ-003；DES-002
  - 前置依赖：TASK-001；[10 TASK-002](../10-service-governance/task.md)（并发计数）；质量分量在 [10 TASK-003](../10-service-governance/task.md) 完成前按样本不足处理
  - 验证：`matching.spec.ts`、`matching.int-spec.ts`。
- [ ] TASK-003 首页、市场页与详情页
  - 关联：REQ-004；DES-003
  - 前置依赖：TASK-001（接口契约确定后可并行）
  - 验证：`e2e/marketplace.spec.ts`。
