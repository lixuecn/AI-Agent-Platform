# 12 Agent 市场与规则匹配 — 任务

前置目录：[07](../07-agent-registry/task.md)、[10](../10-service-governance/task.md)、[11](../11-pricing-rewards/task.md)（TASK-001）。

质量统计（成功率、P50、评分、热门验收次数）依赖 [10 TASK-003](../10-service-governance/task.md)、[13](../13-job-dispatch/task.md)、[16](../16-acceptance-reviews/task.md)，接入前按“样本不足”处理（见 [design 分阶段交付](design.md#分阶段交付)），以下标“待 13/16”的项不影响本目录勾选。

- [x] TASK-001 市场查询、详情与热门接口
  - 关联：REQ-001、REQ-002、REQ-004.01；DES-001
  - 前置依赖：[07 TASK-004](../07-agent-registry/task.md)；[10 TASK-001](../10-service-governance/task.md)；[11 TASK-001](../11-pricing-rewards/task.md)
  - 验证：`apps/api/test/marketplace.int-spec.ts`、`packages/database/test/executable-version.int-spec.ts`。
  - 改动：
    - 新增 `packages/contracts/src/marketplace.ts`、`apps/api/src/marketplace/{marketplace.module,marketplace.controller,marketplace.service,market-view}.ts`、测试夹具 `apps/api/test/market-fixtures.ts`；
    - 修改 `packages/database/src/repositories/registry.ts`（`judgeExecutable` 单处规则、批量 `resolveExecutableVersions`）、`apps/api/src/registry/registry.controller.ts`（能力字典公开）、`apps/api/src/app.module.ts`、`apps/api/test/registry-helpers.ts`（`publishViaApi`）。
  - 结果：市场接口 13 项、可执行判定 5 项通过。
  - 待 13/16：评分的数值与 `recommended` / `rating` 排序；热门的“近 30 天验收通过次数”口径；详情的评价分页。成功率与 P50 已由 10 阶段 2 接入（2026-12-21，`apps/api/test/developer-invocations.int-spec.ts` 第 4 项）。
  - 已由 16 接入（2026-12-22）：评分（近 90 天、样本 ≥ 3 才可信）、`recommended`（质量 = 成功率与评分 `qualityScore`，再按样本）与 `rating` 排序、热门按近 30 天验收通过次数、详情评价分页；排序游标带统计版本。证据：`apps/api/test/marketplace.int-spec.ts`、`ratings.int-spec.ts`、`acceptance-cr.int-spec.ts` I-06 / R2-I01、`matching.spec.ts`。
- [x] TASK-002 规则匹配服务
  - 关联：REQ-003；DES-002
  - 前置依赖：TASK-001；[10 TASK-002](../10-service-governance/task.md)（并发计数）；质量分量在 [10 TASK-003](../10-service-governance/task.md) 完成前按样本不足处理
  - 验证：`apps/api/test/matching.spec.ts`、`apps/api/test/matching.int-spec.ts`。
  - 改动：新增 `apps/api/src/scheduler/matching/{matching.module,matching.service,score,input-check}.ts`；修改 `packages/service-governance/src/leases/leases.ts`（`limitOf`、`leaseOccupancies`）。
  - 结果：单测 8 项、集成 7 项通过（AT-09）。
  - 待 13：报价流程调用 `MatchingService.match` 并处理 `queued` 等待超时与 `complete: false`。
- [x] TASK-003 首页、市场页与详情页
  - 关联：REQ-004；DES-003
  - 前置依赖：TASK-001（接口契约确定后可并行）
  - 验证：`apps/web/e2e/marketplace.spec.ts`、`apps/web/e2e/shell.spec.ts`、`apps/web/test/{navigation,market-session,market-page}.spec.*`。
  - 改动：
    - 新增 `apps/web/src/features/marketplace/{api.ts,AgentCard.tsx}`、`apps/web/src/pages/market/{Market,AgentDetail}.tsx`；
    - 修改 `apps/web/src/pages/Home.tsx`、`apps/web/src/{navigation.ts,router.tsx}`、`apps/web/src/features/auth/session.ts`（401 保留公开查询）、`apps/web/src/features/registry/api.ts`。
  - 结果：E2E 2 项（含移动视口）与 shell 更新通过；web 单测 41 项通过。
  - 待 13：`/jobs/new` 发布页预选 `agentId` 指定的服务（当前验证到登录后回到该地址）。

## 验证汇总（2026-12-20，CR 第 2 轮修复后）

- `pnpm typecheck`、`pnpm lint`：16/16 通过。
- `pnpm test`：contracts 57、database 117、tools 136、web 41、agent-gateway 95、service-governance 22、worker 7、api 240，全部通过；agent-runtime 11 通过、8 跳过（需 S3，原有）。
- `pnpm test:e2e`：39 项通过。`pnpm test:provider`：46 项通过。

## CR 记录

- 自测发现 1 项并修复：游客打开市场时，`/users/me` 的 401 触发会话失效处理，移除了正在请求的市场查询，页面停在加载中。公开查询改为标记 `meta.public` 保留；`market-session.spec.ts` 在不修复时失败。
- 第 1 轮（Codex）提出 7 项，全部确认并修复：
  1. 匹配在硬过滤前截断候选池（500）→ 键集分批扫描，全局前 5，上限返回 `complete: false`；
  2. 私有详情可能写入游客缓存并在 401 后保留 → 会话确认后才请求、`gcTime: 0`；
  3. 批量 Schema 校验阻塞事件循环 → 按 Schema 内容去重 + 累计时间预算；
  4. 粗筛与批量判定可能读到不同版本 → 粗筛返回版本 ID，不一致则跳过；
  5. 空页仍有游标时前端提前结束 → 显示“继续查找”；
  6. 热门受扫描上限影响 → SQL 预筛当前版本非离线，最多 25 批；
  7. 时间游标校验不严 → 类型、格式、往返一致校验。
- 第 2 轮（Codex，最后一轮）：确认第 1 项（分批排序）、第 4 项（版本一致）、第 5 项（空页续查）已修复；另提 4 项，全部确认并修复：
  1. 会话查询失败时详情页一直停在加载中 → 显示会话错误与重试（`market-page.spec.tsx` 覆盖真实详情页）；
  2. 校验预算在最后一次校验越界后未标记耗尽 → 每次校验后检查，扫描在下一个服务前停止；
  3. 热门仍可能被大量凭据失效的服务遮挡 → SQL 预筛开发者身份与凭据有效（必要条件，主机匹配仍由判定检查），510 个失效服务的回归；
  4. 0000 年游标导致数据库错误 → 年份限制为 0001–9999。
