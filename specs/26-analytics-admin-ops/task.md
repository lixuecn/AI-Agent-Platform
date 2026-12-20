# 26 完整看板与运营后台增强（P1） — 任务

前置目录：[17](../17-dashboard/task.md)、[18](../18-admin-console/task.md)、[10](../10-service-governance/task.md)、[19](../19-deployment-delivery/task.md)、[21](../21-circuit-breaker-failover/task.md)。

- [ ] TASK-001 趋势接口与日聚合
  - 关联：REQ-001；DES-001
  - 前置依赖：[17 TASK-001](../17-dashboard/task.md)；[10 TASK-003](../10-service-governance/task.md)
  - 验证：`trends.int-spec.ts`。
- [ ] TASK-002 下钻与告警详情
  - 关联：REQ-002、REQ-003；DES-002
  - 前置依赖：TASK-001；[18 TASK-004](../18-admin-console/task.md)
  - 验证：`drilldown.int-spec.ts`。
- [ ] TASK-003 趋势页面
  - 关联：REQ-004；DES-003
  - 前置依赖：TASK-001、TASK-002
  - 验证：`e2e/dashboard-trends.spec.ts`。
- [ ] TASK-004 运营字典与治理配置版本化
  - 关联：REQ-005、REQ-006；DES-004
  - 前置依赖：[18 TASK-001](../18-admin-console/task.md)；[07 TASK-001](../07-agent-registry/task.md)；[21 TASK-001](../21-circuit-breaker-failover/task.md)
  - 验证：`admin-config.int-spec.ts`。
- [ ] TASK-005 审核统计
  - 关联：REQ-007；DES-005
  - 前置依赖：[18 TASK-002](../18-admin-console/task.md)
  - 验证：`review-stats.int-spec.ts`。
- [ ] TASK-006 队列技术管理与二次认证
  - 关联：REQ-008；DES-006
  - 前置依赖：[19 TASK-001](../19-deployment-delivery/task.md)
  - 验证：`step-up.int-spec.ts`。
- [ ] TASK-007 受控重放与补偿
  - 关联：REQ-009；DES-007
  - 前置依赖：[13 TASK-008](../13-job-dispatch/task.md)；[18 TASK-003](../18-admin-console/task.md)
  - 验证：`replays.int-spec.ts`。
- [ ] TASK-008 管理页面
  - 关联：REQ-010；DES-008
  - 前置依赖：TASK-004–TASK-007
  - 验证：`e2e/admin-operations.spec.ts`。
