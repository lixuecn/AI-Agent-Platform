# 26 完整看板与运营后台增强（P1） — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) FR-16（P1 趋势、分位耗时、按日期/服务/能力筛选、告警详情，指标可追溯）、FR-20（运营字典、P1 服务治理配置及审核统计、队列技术管理界面独立认证、受控补偿及重放）、FR-10（治理配置变更审计）、§12.1、§12.4、AT-27。

## 目标

在基础工作台与管理后台之上，为三类角色提供趋势、分位耗时、筛选、下钻与告警详情；为管理员和运维提供运营字典、治理配置、审核统计、队列技术管理与受控重放。所有统计可追溯，所有配置变更版本化并审计，不能绕过幂等与计费约束。

## 用户

任务发布者、Agent 开发者、管理员/审核员、运维人员。

## 范围

- 消费者：任务数/费用趋势、按服务的花费排行、成功/失败/未知分布。
- 开发者：自有服务调用量、成功率、P50/P95、错误码分布、并发与排队等待、贡献奖励趋势（仅自有服务）。
- 管理员：队列积压与最老等待、活动 Run、服务可用率、未知结果率、Webhook 延迟、SSE 断线、扫描失败、积分对账不一致、告警详情。
- 筛选：日期范围、服务、能力；图表下钻到明细列表。
- 运营字典：分类、能力（[07](../07-agent-registry/requirements.md) 能力字典）、价格上限、默认并发阈值、审核规则清单、匹配权重（[23](../23-planner-dynamic-matching/requirements.md)）。
- 治理配置：健康探测间隔与阈值（[10](../10-service-governance/requirements.md)）、熔断阈值与冷却（[21](../21-circuit-breaker-failover/requirements.md)）、重试策略上限。
- 审核统计：待审数量、平均审核时长、驳回原因分布、按审核员统计。
- 队列技术管理：agent-dispatch、agent-status、workflow-control、agent-health、artifact-ingest、settlement 的积压、失败任务查看；独立认证，不暴露公网。
- 受控重放与补偿：对失败的 Outbox 事件或队列任务重放；对卡住的 Invocation 触发核对。
- 凭据轮换提醒（[08](../08-agent-verification-credentials/requirements.md)）。

## 非目标

- 外部 BI 导出；实时大屏。
- 争议工单本身（见 [25](../25-evaluation-disputes/requirements.md)）。
- 模型价格版本（仅 P2 平台托管 Agent 需要，见 [28](../28-hosted-agents/requirements.md)）。

## 需求

### REQ-001 统计接口

- 业务规则：`GET /api/v1/dashboard/trends?view&metric&from&to&agentId&capability&granularity=hour|day`；数据来自 [10](../10-service-governance/requirements.md) `agent_metrics`、Job/Run/Invocation、积分与奖励流水；时间范围最长 90 天；开发者只能查询自有服务，消费者只看自己的任务；零样本返回空序列与「暂无数据」标识。
- 异常边界：越权查询他人服务 403；范围超限 422。
- 验收条件：统计值与数据库明细聚合一致（测试中直接 SQL 对比）；开发者查询他人服务 403（AT-27）。

### REQ-002 下钻与追溯

- 业务规则：每个图表点可跳转到对应明细列表（任务、调用记录、流水），列表筛选条件与图表一致。
- 验收条件：点击某日失败数跳转后列表条数等于该数。

### REQ-003 告警详情（管理员）

- 业务规则：展示告警触发时间、指标值、阈值、关联资源与处理记录；告警来源为 [19](../19-deployment-delivery/requirements.md) 规则与 [18](../18-admin-console/requirements.md) 告警列表。
- 验收条件：模拟对账不一致后告警详情可见并可跳到对账记录。

### REQ-004 页面

- 业务规则：`/dashboard` 增加趋势页签；ECharts 图表；颜色与文字双重表达；loading/empty/error/forbidden 状态。
- 验收条件：E2E：开发者筛选服务与日期后图表与明细一致。

### REQ-005 运营字典

- 业务规则：`/api/v1/admin/dictionaries/:type` CRUD；每次修改生成新版本（不覆盖历史），记录操作人与理由；能力字典项被已发布版本引用时不可删除，只能停用；价格上限变更只影响新提交的版本。
- 验收条件：修改价格上限后超限的新草稿提交被拒、已发布版本不受影响；删除被引用能力返回 409；审计可查。

### REQ-006 治理配置

- 业务规则：配置项有范围校验（例如探测间隔 30–600 秒）；生效通过配置版本号广播给 Worker（Redis 发布 + 定时拉取兜底）；变更写审计（FR-10）。
- 验收条件：修改熔断阈值后新阈值在 1 分钟内生效；越界值 422；审计记录含前后值。

### REQ-007 审核统计

- 业务规则：`GET /admin/review-stats?from&to`，数据来自审核记录。
- 验收条件：统计与审核记录明细一致。

### REQ-008 队列技术管理

- 业务规则：Bull Board 挂载在独立路径，仅 OPERATOR/ADMIN 且需二次认证（独立的管理会话，15 分钟过期）；生产仅内网/VPN 可达（Nginx 规则，[19](../19-deployment-delivery/requirements.md)）；界面中的「重试」「删除」操作禁用，改由 REQ-009 的受控重放执行。
- 验收条件：普通用户与未二次认证的管理员访问被拒；公网路径不可达（部署检查）。

### REQ-009 受控重放与补偿

- 业务规则：`POST /admin/replays {kind: outbox|queue-job|invocation-reconcile, id, reason}`；重放复用原业务幂等键，不能生成新的计费或调用单元；UNKNOWN 调用只能触发核对，不能直接重新派发；每次重放记录审计与结果。
- 验收条件：对已成功结算的事件重放不产生重复流水；UNKNOWN 调用的重放请求只触发核对（AT-27）。

### REQ-010 页面

- 业务规则：`/admin/dictionaries`、`/admin/governance`、`/admin/review-stats`、`/admin/replays`。
- 验收条件：E2E：修改字典 → 查看审计 → 重放失败的 Outbox 事件。

## 待确认项

1. 图表库 ECharts 需确认引入（PRD §7.1 已列）。
2. 二次认证方式：假设为重新输入密码；TOTP 另行评估。
3. 依赖：@bull-board/api、@bull-board/express（或 Nest 适配）需确认。
