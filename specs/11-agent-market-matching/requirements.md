# 11 Agent 市场与自动匹配 — 需求

来源：[PRD](../../docs/AI-Agent-Platform-PRD.md) §2（游客浏览公开 Agent）、FR-03（P0 部分）、FR-04（执行方式：自动匹配）、§6（/、/agents、/agents/:id；市场移动端基础适配）、§9（GET /agents）、AT-03。

## 目标

让用户（含游客）发现、筛选并了解公开 Agent，直接运行；在提交任务时提供可解释、不超预算的自动匹配。

## 用户

游客、普通用户。

## 范围

- 首页（产品入口、热门 Agent、登录入口）。
- 市场列表：搜索、分类/标签筛选、分页、价格排序；卡片信息。
- Agent 详情：能力、使用示例、作者信息、版本、评价记录、直接运行。
- 在线状态计算。
- 自动匹配 MVP（规则过滤 + 标签匹配 + 历史质量排序）与任务执行方式 `auto`。

## 非目标

- 收藏、语义向量检索、智能路由与负载综合排序（P1，见 [21-market-intelligence](../21-market-intelligence/requirements.md)）。
- “添加到工作流”（P1，依赖 [15-workflow-editor](../15-workflow-editor/requirements.md)；P0 不显示该按钮）。
- 信用指标计算本身（见 [10 REQ-004](../10-acceptance-reviews/requirements.md)）。

## 需求

### REQ-001 市场列表

- REQ-001.01 查询：`GET /api/v1/agents?scope=market&keyword&categoryId&tagIds&sort&page&pageSize`（PRD §9 “查询市场”，`scope` 缺省为 market），公开接口（游客可用）；只返回 PUBLISHED 且 PUBLIC、未下架的 Agent；keyword 匹配名称与简介（不区分大小写）；tagIds 为“包含任一”；sort ∈ `price_asc`、`price_desc`、`rating`、`newest`（默认 newest）；pageSize ≤ 50。
  - 异常边界：非法 sort 或 pageSize 返回 400；无结果返回空列表。
  - 验收条件：私有 Agent 与他人草稿不出现（AT-03）；价格排序结果按参考积分单调；筛选结果条数与数据库一致。
- REQ-001.02 卡片字段：名称、简介、头像、分类、标签、评分（或“暂无可信评分”）、成功率（或“暂无可信数据”）、参考积分、在线状态、内置标识。数据来自当前发布版本与 [10](../10-acceptance-reviews/requirements.md) 的信用统计。验收：列表与详情中同一 Agent 的字段值一致（FR-03 验收）。

### REQ-002 在线状态

- 业务规则：离线 = 当前发布版本的模型不可用或任一工具被禁用；忙碌 = 当前 RUNNING 的 Run（含节点运行）数 ≥ `AGENT_BUSY_THRESHOLD`（默认 5）；否则在线。状态以文字 + 颜色展示。
- 验收条件：禁用 Agent 所用工具后状态变为离线；构造 5 个运行中 Run 后显示忙碌。

### REQ-003 Agent 详情

- REQ-003.01 详情：`GET /api/v1/agents/:id` 的非 owner 视图（公开接口，扩展 [06 REQ-002.06](../06-agent-management/requirements.md)）返回能力（简介、分类、标签、工具名称、输入字段说明）、使用示例、作者（昵称、头像）、当前版本号与发布时间、信用指标（含统计窗口与样本数）、在线状态；不返回 System Prompt 与完整配置。非公开或未发布返回 404。验收：响应不含 systemPrompt 字段。
- REQ-003.02 使用示例：Agent 元数据新增可选“使用示例”（0–3 条，每条 ≤ 500 字符），在 Agent 配置页编辑，随版本冻结（见待确认 1）。验收：发布后详情显示示例。
- REQ-003.03 评价记录：详情页分页显示 [10 DES-004](../10-acceptance-reviews/design.md) 提供的公开评价。
- REQ-003.04 直接运行：登录用户点击“运行”进入 `/jobs/new?agentId=`；游客点击跳转登录后回到详情页。验收：E2E 游客点击运行 → 登录 → 回到详情。

### REQ-004 自动匹配

- REQ-004.01 匹配接口：`POST /api/v1/agents/match {description, categoryId?, tagIds?, budgetCredits}`（需登录）。
  - 业务规则：候选 = （PUBLIC 且开启自动接单）或 当前用户自己的已发布 Agent；过滤：可运行判定通过、非离线、参考积分 ≤ 预算、能力合格（categoryId 给定时分类一致；tagIds 给定时至少命中 1 个；未给标签时用描述文本与标签名做关键字命中，至少命中 1 个）；排序分 = 标签命中数 × 0.5 + 成功率（无可信数据按 0.5）× 0.3 + 星级/5（无可信评分按 0.5）× 0.2；返回前 5 个及匹配依据（命中标签、成功率、评分、参考积分、是否在预算内）。
  - 异常边界：无候选时返回空列表与提示文案“未找到合适的 Agent，请手动选择或调整需求/预算”，不返回任何虚构 Agent。
  - 验收条件：集成测试：预算低于所有参考积分时返回空；返回结果参考积分均 ≤ 预算；每个结果带匹配依据（FR-03 验收）。
- REQ-004.02 自动匹配执行方式：`POST /api/v1/jobs` 支持 `mode:"auto"`（无需 agentId）：服务端以相同规则匹配并选第一名，把匹配依据写入任务；无候选时返回 422 `NO_MATCHING_AGENT`，不冻结积分、不入队。其余规则同 [07 REQ-001](../07-job-execution/requirements.md)。验收：任务详情展示所选 Agent 与匹配依据；无匹配时无任务记录。
- REQ-004.03 发布任务页：选择“自动匹配”时实时预览候选（防抖 500 ms），提交前显示将使用的 Agent 与依据。

### REQ-005 首页

- 业务规则：`/` 展示产品简介、热门 Agent（近 30 天被正式任务使用次数最多的 8 个公开 Agent，不足时按发布时间补齐）、登录/注册入口（已登录显示“进入工作台”）。`GET /api/v1/market/featured` 公开接口。
- 验收条件：E2E 游客打开首页看到热门 Agent 卡片与登录入口。

### REQ-006 页面

- `/agents` 市场页：搜索框、分类与标签筛选、排序、分页、卡片网格；`/agents/:id` 详情页；两者支持移动端基础适配（≤ 768 px 单列）；Loading/Empty/Error 状态。
- 验收条件：E2E：搜索 → 筛选 → 进入详情 → 运行；Playwright 移动视口下卡片单列显示。

## 待确认项

1. “使用示例”字段：FR-02 配置表未列，但 FR-03 详情需要；假设作为可选元数据加入 Agent 草稿与版本快照（修改 06 的 schema）。
2. 自动匹配候选范围与排序权重、忙碌阈值（5）、热门统计窗口（30 天）均为假设值。
3. 自动匹配是否需要用户确认所选 Agent：假设提交时由服务端选第一名，页面提前展示预览。
