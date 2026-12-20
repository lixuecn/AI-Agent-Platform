# 11 服务报价、平台费与贡献奖励 — 任务

前置目录：[03-credits](../03-credits/task.md)（已完成）、[07-agent-registry](../07-agent-registry/task.md)（TASK-001）。

- [ ] TASK-001 价格版本、平台费规则与报价计算
  - 关联：REQ-001、REQ-002；DES-001
  - 前置依赖：[07 TASK-001](../07-agent-registry/task.md)
  - 验证：`pricing.spec.ts`、`pricing.int-spec.ts`。
- [ ] TASK-002 冻结扩展与按报价项部分结算
  - 关联：REQ-003；DES-002
  - 前置依赖：[03 TASK-002](../03-credits/task.md)（可与 TASK-001 并行）
  - 验证：`credits-settle-items.int-spec.ts`；03 原有测试全部通过。
- [ ] TASK-003 贡献奖励账簿、接口与页面
  - 关联：REQ-004；DES-003
  - 前置依赖：TASK-002；[06 TASK-002](../06-developer-center/task.md)
  - 验证：`rewards.int-spec.ts`、`e2e/developer-rewards.spec.ts`。
- [ ] TASK-004 对账扩展
  - 关联：REQ-005；DES-004
  - 前置依赖：TASK-003；[13 TASK-001](../13-job-dispatch/task.md)（quotes 表）
  - 验证：`reconcile-v2.int-spec.ts`。
