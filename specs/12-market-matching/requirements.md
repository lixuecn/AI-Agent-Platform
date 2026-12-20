# 12 Agent 市场与规则匹配 — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) §2（游客浏览公开市场）、FR-06（市场与发现）、FR-08（智能匹配：P0 规则匹配、硬过滤、评分、稳定排序、推荐原因）、§6（/、/agents、/agents/:id）、§11.1（GET /agents、/agents/:id）、AT-09。

## 目标

让游客与用户发现已审核发布的外部 Agent，了解能力、输入输出要求、报价、健康与数据披露；为任务提供可复现、可解释、不超预算的规则匹配候选。

## 用户

游客、任务发布者；13 的报价流程（调用匹配服务）。

## 范围

- 首页（热门服务、发布任务入口）。
- 市场列表：搜索、能力/分类/标签筛选、排序、分页；Agent 卡片。
- Agent 详情：能力与 Schema 摘要、使用示例、报价、健康、执行模式、服务方信息、数据披露规则、评价（16 提供）。
- 规则匹配服务：硬过滤、四项加权评分、稳定排序、推荐原因。

## 非目标

- 报价确认与 Job 创建（见 [13](../13-job-dispatch/requirements.md)）。
- 收藏（P1，见 [27](../27-social-login-favorites/requirements.md)）；动态评分、AI Planner 拆解能力（P1）与语义/向量匹配（P2）（见 [23](../23-planner-dynamic-matching/requirements.md)）。
- 加入工作流（P1，见 [24](../24-workflow-editor/requirements.md)）。
- 指标与评价的计算（见 [10](../10-service-governance/requirements.md)、[16](../16-acceptance-reviews/requirements.md)）。

## 需求

### REQ-001 市场列表

- REQ-001.01 查询：`GET /api/v1/agents?keyword&capabilityId&category&tags&mode&sort&cursor&limit`（游客可用）：只返回可执行判定通过的 public Agent 当前版本（07 REQ-006，OFFLINE 仍展示但标注“离线”且不可调用，DISABLED/PAUSED/未发布不出现）；keyword 匹配名称与描述；sort ∈ `recommended`（默认，按质量与样本）、`price_asc`、`price_desc`、`rating`、`newest`；limit ≤ 50，cursor 分页。
- REQ-001.02 卡片：名称、头像、分类、能力、简介、报价（免费/固定积分）、健康状态、评分与样本量（样本不足显示“暂无可信评分”）、成功率与样本量、执行模式（同步/异步）、预计耗时（历史 P50，标注“历史统计，非保证”）。不展示 Endpoint 与凭据（PRD FR-06）。
- 验收条件：私有 Agent 不出现；禁用 Agent 不出现；样本不足时不展示评分数值（PRD FR-06 验收）；列表与详情同一字段一致。

### REQ-002 Agent 详情

- 业务规则：`GET /api/v1/agents/:id`：当前版本的描述、能力、输入 Schema 字段说明（标题、类型、是否必填、长度限制）、输出说明、使用示例（0–3 条，随版本冻结）、报价、健康、执行模式、超时、服务方显示名与简介、数据处理声明（dataPolicy）与“任务数据将发送给独立服务方”的提示、评价（分页，16 提供）、版本号与发布时间。私有（非 owner）或不可发现返回 404。
- 验收条件：响应不含 executeUrl、healthUrl、credentialRef；非公开返回 404。

### REQ-003 规则匹配服务

- REQ-003.01 输入：`{requiredCapabilities[], input?, budgetCredits, executionMode?, dataScope?, viewerId}`（P0 能力由用户选择或模板给出）。
- REQ-003.02 硬过滤（PRD FR-08）：版本已发布且可执行；健康非 OFFLINE；声明所需能力；输入兼容（给定 input 时通过该版本 inputSchema 校验）；可见性允许；报价（含平台费）≤ 预算；当前并发未满或满载可接受有期限等待（标记 `queued`）；执行模式满足要求；dataPolicy 覆盖所需数据范围。
- REQ-003.03 评分：技能匹配 40%（命中所需能力比例；精确能力 1.0）、质量 30%（成功率与平均星级各半，样本不足用中性先验 0.5 并标注）、价格优势 20%（1 − 报价/预算，下限 0）、负载优势 10%（1 − 当前并发/上限）；各分量归一化至 0–1，总分 × 100；同分按“最近未被分配的等待时间更长者优先”，再按 agentId 升序（稳定 tie-break）。
- REQ-003.04 输出：每个能力的候选列表（前 5），含总分、各分量、推荐原因文案、报价、是否满载排队、样本不足标记；无候选时返回空并给出被过滤原因统计（如“3 个服务超预算、1 个离线”），不虚构候选。
- 验收条件：集成测试：超预算、OFFLINE、私有未授权、Schema 不兼容的服务不出现在候选中；相同输入两次评分结果一致；权重之和为 1；样本不足标注（AT-09）。

### REQ-004 首页与页面

- REQ-004.01 首页 `/`：产品简介、热门服务（近 30 天被验收通过次数最多的 8 个公开 Agent，不足按发布时间补齐）、“发布任务”“浏览市场”“成为开发者”入口。`GET /api/v1/market/featured`。
- REQ-004.02 `/agents` 市场页与 `/agents/:id` 详情页：Loading/Empty/Error 状态；移动端可浏览（≤ 768 px 单列）；详情页“使用此服务发布任务”跳转 `/jobs/new?agentId=`，游客先登录再返回。
- 验收条件：E2E：游客首页 → 市场搜索与筛选 → 详情 → 点击发布 → 登录 → 回到发布页并预选该服务。

## 待确认项

1. 评分权重与先验为 PRD 初始建议；“等待时间”tie-break 的定义（距上次被分配的时间）为假设。
2. 热门统计口径（验收通过次数、30 天）为假设。
3. 满载服务进入有期限等待的最长时间（默认 5 分钟）为假设，超时由 13 处理为失败或重新报价。
