# 19 验收记录 · 2026-12-23

本机 macOS，独立 PostgreSQL 与 Redis，Provider 为 05 mock。通过指表中测试通过，未覆盖的实际环境单独列出。API、Worker 分别对应 apps/api/test 和 apps/worker/test，Web 对应 apps/web/e2e，其余包对应 packages/包名/test。表中简写省略 .int-spec.ts 或 .spec.ts 后缀。

| PRD | 场景 | 用例 | 结果 |
|---|---|---|---|
| AT-01 | 认证与停用 | API auth、auth-hardening、user-admin，Web auth | 通过 |
| AT-02 | 跨用户与角色 | API ownership-matrix、delivery、roles、admin-access | 通过，矩阵遍历 25 个操作 |
| AT-03 | 独立服务 | infra/checks/provider.sh | 本机健康与契约通过，独立容器待验 |
| AT-04 | 文本、图片真实调用 | Web demo-v2，手册中 live 步骤 | 三类 mock 通过，真实模型未验 |
| AT-05 | 发布、版本、暂停 | API registry-lifecycle，database executable-version | 通过 |
| AT-06 | 错误凭据 | API credentials、agent-test，agent-gateway interface-test | 通过 |
| AT-07 | Schema 与非法响应 | API schema-compile，agent-gateway gateway | 通过 |
| AT-08 | 兼容协议 | agent-gateway adapters、gateway | 通过 |
| AT-09 | 公开与私有匹配 | API matching、marketplace | 通过 |
| AT-10 | 报价与冻结 | API jobs-api | 通过 |
| AT-11 | 重复提交 | API jobs-api，Worker outbox | 通过 |
| AT-12 | 后台执行及重开 | Worker execution，Web run-realtime、workflow-template | 后台与刷新通过，关闭整个浏览器未单测 |
| AT-13 | 同步交付 | Worker execution，agent-gateway gateway | 通过 |
| AT-14 | 异步查询与占用 | Worker execution、execution-cr，Web demo-v2 | 通过 |
| AT-15 | 退避与同键重试 | Worker execution、retry | 通过 |
| AT-16 | 超时与核对 | Worker execution-cr、reconcile | 通过 |
| AT-17 | 中断与过期租约 | Worker execution、execution-cr | 故障模拟通过 |
| AT-18 | 全局并发 | service-governance leases，Worker execution-cr | 并发竞争通过 |
| AT-19 | 隔离与恢复 | Worker agent-health、agent-health-retry，API governance-api | 通过 |
| AT-20 | 依赖图与汇合 | workflow-engine dag-engine，Worker workflow-run | 通过 |
| AT-21 | 工作流恢复 | Worker workflow-run，API jobs-template | 通过 |
| AT-22 | 续传与快照 | API delivery，Web run-realtime | 通过 |
| AT-23 | 产物与越权 | Worker artifact-ingest，API delivery，Web artifacts | 通过 |
| AT-24 | 并发冻结 | database credits、credits-constraints，API jobs-api | 通过 |
| AT-25 | 结算与奖励 | database credits-settle-items、rewards、reconcile | 通过 |
| AT-26 | 验收与重做 | API acceptance、acceptance-cr、redo，Web acceptance | 通过 |
| AT-27 | 看板与审计 | API dashboard、audit、admin-ops，Web admin | 通过 |
| AT-28 | SSRF、凭据与文件 | agent-gateway ssrf、artifact-download，API redact、credentials，Worker artifact-ingest | 应用测试通过，容器 metadata 拒绝未验 |
| AT-29 | 外发与附件 | API jobs-api、jobs-template，Worker execution | 换服务时沿用原确认返回 422，附件仍为 404，重新确认后通过 |
| AT-30 | 取消与释放 | Worker execution、execution-cr | 通过 |
| AT-31 | 部署及恢复 | infra/checks/drill.sh、compose.sh，Web capacity | 本机恢复和短测通过，Compose 待验 |

## 复跑与演示

安装 Node 22、pnpm 10 和 Chromium，按根环境模板配置独立 DATABASE_URL_TEST、REDIS_URL_TEST。测试会清空测试数据，禁止共享生产库。按顺序执行，避免并行使用同一数据库。

```bash
pnpm install --frozen-lockfile
pnpm build && pnpm lint && pnpm typecheck
pnpm test
pnpm test:provider && infra/checks/provider.sh
pnpm --filter @agent-studio/web exec playwright install chromium
pnpm test:e2e --workers=1
STUDIO_DEMO=1 pnpm --filter @agent-studio/web test:e2e demo-v2.spec.ts capacity.spec.ts --workers=1
pnpm audit --prod --audit-level high
```

- 工作区测试 1115 通过，未配置 S3，跳过对应存储契约 8 项。Provider 单独 46 通过，契约 11 通过。常规 Chromium 52 通过，单独演示与容量 2 通过。上述回归在锁文件安全升级前完成。升级后冻结安装、构建、lint、typecheck、契约导出和恢复演练通过，生产依赖审计未报告已知漏洞。升级后补充换服务重确认断言，复跑 jobs-api、metrics、ownership-matrix 共 21 项通过。
- demo-v2 在测试库中建立开发者、用户、管理员和积分，使用测试域名验证，注册并审核文案、代码、图片服务，浏览市场，确认预算与外发，观察异步图片任务、验收、奖励和后台记录。模板执行另跑 workflow-template，断线与重复事件看 run-realtime，服务故障及未知结果由 Worker 集成测试覆盖。未把所有故障注入串成一个浏览器脚本。
- 本机 50 个独立会话，10 个并发 Run，250 次读取、10 次受理、90 条事件。按排序第 ceil(0.95×N) 个样本计算，读取 P95 为 469 ms（目标 500），受理 639 ms（目标 1000），事件送达 445 ms（目标 2000）。读取包括当前用户、积分账户与任务列表。短测直连测试 API，不包含生产 TLS、Nginx、长期负载或真实外部模型耗时。单机 Compose 容量结论待测。
- 恢复演练使用临时集群，创建普通运行角色，写入 127 积分，备份并恢复到新空库，余额为 127，重复恢复被拒绝。账户、奖励和结算差异各 0，API 健康返回数据库和 Redis 均 up。样本未产生真实奖励或结算，未恢复生产文件卷。
- 未运行远程 GitHub Actions 及故意失败验证。Linux 验收需运行 infra/checks/compose.sh、独立服务方部署、核对代理首事件与上传限制、出站策略和五阶段日志，记录镜像摘要及结果。上线步骤见[手册](README.md)。
