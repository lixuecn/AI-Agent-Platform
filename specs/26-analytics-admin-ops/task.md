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

## 后续事项（来自其他目录）

- [ ] **平台结果列表索引**：10 `platformOutcomeInvocationIds` 按 `(created_at, id)` 排序加派生分类，缺少对应索引；用真实规模数据跑 `EXPLAIN (ANALYZE, BUFFERS)`，评估部分索引与原始状态预过滤。来源：[18](../18-admin-console/task.md) 第二批 R2-A02。
- [ ] **核对补投扫描的执行计划**：大规模积压下的执行计划与索引评估。来源：[18](../18-admin-console/task.md) 第一批 CR 第 2 轮。
- [ ] **健康总览与举报列表聚合下推**：健康总览按 Agent 并行调用 `metricsSummary`、举报列表读取入选评价的全部举报，改为数据库侧聚合与每组限量。来源：[18](../18-admin-console/task.md) 第一批 CR A-03。
- [ ] **核对跟踪的范围与规模**：`useReconcileWatcher` 只在管理后台布局挂载时工作（整页刷新或离开后台后不再跟踪），每条核对独立轮询、无并发限制；按实际积压量评估批量查询或提升到登录态布局。来源：[18](../18-admin-console/task.md) 第二批 CR 第 3 轮。
- [ ] **核对跟踪自动化用例补强**：连续 500 直到停止、`500 → 500 → PENDING → 500` 验证退避序列（30 秒封顶）与计数归零。来源：[18](../18-admin-console/task.md) 第二批 R4-A01。
- [ ] **管理后台凭据鉴权失败告警覆盖状态查询阶段**：18 告警按调用记录（invocation_attempts）的 401/403 统计，异步任务轮询阶段的凭据被拒没有持久记录；Prometheus 告警已由 Worker 计数覆盖（19 CR B-I02）。来源：[19](../19-deployment-delivery/task.md) CR 第 1 轮。
