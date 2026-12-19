# 22 完整数据看板（P1） — 需求

来源：[PRD](../../docs/AI-Agent-Platform-PRD.md) FR-13（P1：趋势图、Agent 成功率、平均耗时与 P95、模型 Token 用量、费用排行、队列负载；按日期、Agent、模型筛选；只看有权限的数据；数字可追溯）、§2（开发者可见自有 Agent 授权的运行摘要）、§7.1（ECharts）。

## 目标

在 P0 工作台基础上提供趋势与分布分析：用户查看自己的任务与消费，开发者查看自有 Agent 的运行质量，管理员查看全局与队列负载。

## 用户

普通用户、Agent 开发者、管理员。

## 范围

- 用户视角：任务数与积分消耗趋势、按模型 Token 用量、按 Agent 费用排行。
- 开发者视角：自有 Agent 被调用次数、成功率、平均耗时与 P95 趋势（不含他人任务的私密内容）。
- 管理员视角：全局上述指标 + 队列负载（等待数、等待时长）。
- 统一筛选：日期范围、Agent、模型；指标口径说明。

## 非目标

- 自定义报表与导出（PRD 未要求）。
- 实时监控大屏（运维指标见 [14 REQ-003](../14-deployment-delivery/requirements.md)）。

## 需求

### REQ-001 分析接口

- `GET /api/v1/analytics/{trends,agents,models,costs}?from&to&agentId&modelId&granularity=day|week` 按调用者视角返回数据：
  - 用户视角：仅本人任务；
  - 开发者视角（`scope=developer`）：本人拥有的 Agent 的全部正式 Run 聚合指标（次数、成功率、耗时、Token），不返回其他用户的任务标题、输入、输出或用户身份；
  - 管理员视角（`scope=admin`）：全局。
- 指标口径：成功率同 [12](../12-dashboard/requirements.md)；平均耗时与 P95 基于成功 Run（started → finished）；Token 与费用来自 usage_records 与 SETTLE 流水；样本为 0 时返回 null。
- 验收条件：开发者视角响应中不含任务标题与用户 ID；普通用户请求 `scope=admin` 返回 403；构造数据后 P95 计算值与 SQL `percentile_cont(0.95)` 一致。

### REQ-002 队列负载（管理员）

- `GET /api/v1/admin/analytics/queues` 返回各队列当前等待数、活跃数、延迟数、失败数，以及近 24 小时平均等待时长趋势（Run 创建到开始的时间）。
- 验收条件：积压 10 个任务时等待数为 10。

### REQ-003 页面

- `/dashboard` 增加“分析”标签页（用户/开发者视角切换）；`/admin/analytics`（管理员）。ECharts 折线图（趋势）、柱状图（排行）、表格（Agent 指标）；筛选同步 URL；图表数据点可点击跳转到对应明细列表（可追溯）；口径说明可查看；无数据显示“暂无数据”。
- 验收条件：E2E：切换日期范围与 Agent 筛选后图表数据变化与接口一致；点击趋势图某日跳转到该日任务列表。

## 待确认项

1. 开发者能否看到调用其 Agent 的任务数量按用户分布（假设不能，只看聚合）。
2. 大数据量时是否需要预聚合表（假设 P1 先直接查询并建立索引，性能不足时再加日聚合表）。
