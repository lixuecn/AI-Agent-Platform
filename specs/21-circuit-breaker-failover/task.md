# 21 熔断与受控故障切换（P1） — 任务

前置目录：P0 全部完成（重点 [13](../13-job-dispatch/task.md)、[15](../15-workflow-orchestration/task.md)、[12](../12-market-matching/task.md)、[10](../10-service-governance/task.md)）。

- [x] TASK-001 熔断器与匹配排除
  - 关联：REQ-001；DES-001
  - 前置依赖：[10 TASK-003](../10-service-governance/task.md)；[12 TASK-002](../12-market-matching/task.md)
  - 验证：`breaker.spec.ts`、`breaker.int-spec.ts`。
  - 证据（2026-12-26）：service-governance 30/30（含 breaker.spec 5、breaker.int-spec 4）；worker failover.int-spec “S-05”“M-01”；Codex 第 2 轮通过。
- [x] TASK-002 故障切换、切换确认接口与页面
  - 关联：REQ-002、REQ-003；DES-002
  - 前置依赖：TASK-001；[15 TASK-003](../15-workflow-orchestration/task.md)
  - 验证：`failover.int-spec.ts`、`e2e/failover.spec.ts`。
  - 证据（2026-12-26）：worker failover.int-spec 18/18（连跑 5 次稳定）；api switch-requests.int-spec 3/3；`pnpm test:e2e` 53 passed（含 failover.spec）；Codex 第 2 轮通过。

## Codex 第 1 轮 CR 处理（2026-12-26）

结论：不通过（严重 5、一般 4、建议 2）。逐条核实后处理如下：

- [x] S-01 过期派发调用已替换的服务：创建调用与认领 SENT 两处锁内核对 `assignmentId`，并核对调用属于当前分配的服务版本；测试 `failover.int-spec.ts` “S-01”（代理模拟读到旧节点）。
- [x] S-02 异步任务失败不能切换：允许 WAITING_EXTERNAL Run 切换，投递时 Run 转回 RUNNING（contracts 增加转移）；测试“S-02”（受理 → 轮询 FAILED → 切换 → 成功）。
- [x] S-03 多节点待确认补冻结额过期：待确认请求的补冻结额查询时实时计算，确认必须带金额；测试“S-03”（两节点并行）、`switch-requests.int-spec.ts` 不带金额 409。
- [x] S-04 切换后重做唯一约束冲突：重做只复制当前分配，可执行性只查当前分配，冻结额按当前报价项（`redoQuoteTotal`，API 展示与校验同口径）；测试“S-04”。
- [x] S-05 UNKNOWN 路径漏记熔断结果：结果记录移入 `runs.transition`（单一入口）+ 批量失败路径补记；评估对已终态的探测调用补记；测试“S-05”（取消转 UNKNOWN → OPEN 冷却翻倍；删除记录后补记）。
- [x] M-01 确认前未复核候选熔断：确认与自动切换在 Run 锁内复核候选熔断状态，熔断中跳过候选或 409 保持待确认；测试“M-01”。
- [x] M-02 重试去重键在切换前后相同：重试、对齐、恢复重放的键都加入调用 ID；测试“M-02”，既有两处测试改为新键。
- [x] M-03 异步评估漏判连续失败：按恢复以来最长连续失败段判断，事务内查询改为顺序；`breaker.spec.ts` 增加延迟评估用例。
- [x] M-04 余额不足状态码：沿用平台统一的 402 INSUFFICIENT_CREDITS，已更新 D-06。
- [x] A-01 健康探测阻塞恢复器：探测按每批 10 个并发。
- [ ] A-02 switch_requests 的 run/node 组合约束：暂不做。写入路径只从同一节点取 run_id 与 node_run_id，属防御性约束；阈值 CHECK 与 contracts 一致性留给 26 配置化时统一处理。
- [x] 顺带修复：多次切换后用中间服务价格判断范围导致的偶发失败（“每个节点最多切换 2 次”连跑 5 次均通过），见 D-14。

验证（本机，临时注释 `.env` 中 AGENT_ALLOW_INSECURE_ENDPOINTS / VERIFICATION_STUB_FILE，跑完已恢复）：
- `pnpm typecheck`（17/17）、`pnpm lint` 通过；
- `pnpm test --continue`：contracts 75、database 129、workflow-engine 20、agent-runtime 17（+8 skip）、tools 136、web 106、agent-gateway 106、service-governance 30、worker 205、api 420（首轮 1 个旧断言按新规则调整后单独重跑 3/3）全部通过；
- `pnpm test:e2e`：53 passed。

## Codex 第 2 轮回归验收（2026-12-26）：通过

严重 5/5、一般 4/4 已修复，无新增阻塞。后续事项：
- [x] F-01 独立切换请求列表跨快照读取：`switch-requests.service.ts` 改为在可重复读事务内读取；`switch-requests.int-spec.ts` 3/3。
- [ ] F-02 模板重做沿用旧节点定义，编排器预校验可能按原服务输入 Schema 判断（网关仍按实际服务校验，无绕过风险）：留待后续按当前分配读取输入 Schema 并补模板切换后重做用例。
- [ ] A-02 数据库组合约束：按上文延期。
