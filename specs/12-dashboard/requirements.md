# 12 工作台 Dashboard — 需求

来源：[PRD](../../docs/AI-Agent-Platform-PRD.md) FR-13（P0 部分、成功率口径、数据可追溯）、§6（/dashboard）、§9（GET /dashboard/stats）。

## 目标

为登录用户提供工作台：我的 Agent 数、任务状态分布、积分消耗、成功率与最近任务，数字均来自真实记录且可追溯。

## 用户

普通用户、Agent 开发者（登录后默认进入工作台）。

## 范围

- `GET /api/v1/dashboard/stats`：统计卡片与最近任务，支持日期范围。
- `/dashboard` 页面：卡片、成功率口径说明、最近任务、卡片跳转到对应明细。

## 非目标

- 趋势图、Agent 成功率排行、平均耗时与 P95、Token 用量、费用排行、队列负载、按 Agent/模型筛选（P1，见 [22-analytics-dashboard](../22-analytics-dashboard/requirements.md)）。
- 管理端全局监控（见 [13](../13-admin-console/requirements.md)）。

## 需求

### REQ-001 统计接口

- 业务规则：`GET /api/v1/dashboard/stats?from&to`（缺省近 30 天，跨度 ≤ 366 天），只统计当前用户数据：
  - 我的 Agent 数（未删除，按状态分组：草稿、审核中、已发布、已下架）；
  - 任务数：在范围内创建的任务，按状态分组（排队、运行中、待验收、已完成、失败、已取消）；
  - 成功率 = 范围内结束的正式 Run 中 SUCCEEDED 数 / 终态 Run 数（排除用户取消与调试 Run）；终态 Run 为 0 时返回 null；
  - 积分消耗 = 范围内 SETTLE 流水消耗之和；当前冻结积分；
  - 最近 5 个任务（标题、状态、创建时间）。
  - 统计全部来自数据库实际记录，不使用写死值。
- 异常边界：from > to 或跨度超限返回 400。
- 验收条件：集成测试构造数据后断言每个数字；用户 A 的统计不包含用户 B 的数据；无 Run 时成功率为 null。

### REQ-002 工作台页面

- REQ-002.01 卡片：显示上述数字，成功率为 null 时显示“暂无数据”；成功率卡片带“口径说明”提示（PRD FR-13：成功率口径可在界面中查看）。
- REQ-002.02 可追溯：任务状态卡片点击跳转 `/jobs?status=<状态>&from&to`；Agent 卡片跳转 `/my/agents?status=`；积分消耗跳转 `/account/credits?type=SETTLE&from&to`；跳转后列表条数与卡片数字一致。
- REQ-002.03 日期范围：RangePicker 切换后所有卡片刷新，范围同步到 URL。
- 验收条件：E2E：点击“失败”卡片，任务列表条数与卡片数字一致；修改日期范围后数字变化与数据一致。

## 待确认项

1. 默认统计范围（近 30 天）与“任务数”按创建时间归属范围的口径。
2. 成功率口径与 [10 REQ-004](../10-acceptance-reviews/requirements.md) 一致（排除用户取消），PRD 标注需在指标定义中明确。
