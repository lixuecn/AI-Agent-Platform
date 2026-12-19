# 06 Agent 创建与管理 — 需求

来源：[PRD](../../docs/AI-Agent-Platform-PRD.md) §3（内置 Agent）、§4.2（Agent 发布流程）、§4.4（Agent 状态机）、FR-02、§6（/my/agents、/my/agents/:id/edit）、§8（agents、agent_versions、agent_tool_grants）、§9（/agents 相关接口）、AT-02、AT-17。

## 目标

让开发者以“模型 + Prompt + 工具 + 限制”配置创建 Agent，管理草稿与不可变版本，提交发布并下架；为任务执行提供“可运行版本”判定。

## 用户

Agent 开发者；平台（内置 Agent）；管理员（审核，界面见 13）。

## 范围

- Agent 草稿 CRUD、复制、删除无历史草稿、列表筛选。
- 配置字段校验（FR-02 配置表）。
- 发布申请、版本快照（不可变）、版本列表、下架/重新上架。
- 可运行判定服务。
- 分类、标签字典（种子数据）与内置 Agent 种子。
- 页面：我的 Agent、Agent 配置。

## 非目标

- 调试运行（`POST /agents/:id/test`，依赖任务执行链路，见 [07 REQ-007](../07-job-execution/requirements.md)）。
- 管理员审核通过/驳回与强制下架（见 [13-admin-console](../13-admin-console/requirements.md)；本目录提供服务方法）。
- 市场展示、搜索、匹配（见 [11-agent-market-matching](../11-agent-market-matching/requirements.md)）。
- 知识库绑定（P1，见 [18](../18-knowledge-base/requirements.md)）；字典维护界面（P1，见 [23](../23-admin-operations/requirements.md)）。

## 需求

### REQ-001 配置字段与校验

- 业务规则（对应 FR-02 配置表）：
  - 名称 2–40 字符、简介 1–500 字符，去除首尾空白，禁止控制字符；
  - 分类单选、能力标签 1–5 个，必须来自字典；
  - 头像可选（规则同 [02 REQ-004.03](../02-auth-account/requirements.md)），缺省显示默认图标；
  - 模型必须是 [05 REQ-002.01](../05-agent-runtime/requirements.md) 的可用模型；
  - System Prompt、Temperature、Max Tokens、输入/输出 Schema、最大步数、超时遵循 [05 REQ-001](../05-agent-runtime/requirements.md)；
  - 工具只能从已启用工具中选择，所选模型不支持工具调用时不可选工具；
  - 参考积分：非负整数，≤ `AGENT_MAX_REFERENCE_CREDITS`（默认 10000）；
  - 可见性 private/public；自动接单仅 public 可开启。
- 异常边界：任一字段不合法返回 400 及字段路径；草稿允许不完整保存（名称必填），提交发布时做完整校验。
- 验收条件：单元测试覆盖每个字段的边界；集成测试保存不完整草稿成功，提交发布时返回缺失字段列表。

### REQ-002 草稿管理

- REQ-002.01 创建：`POST /api/v1/agents` 创建 DRAFT，owner 为当前用户（需 DEVELOPER 角色）。验收：无 DEVELOPER 角色返回 403。
- REQ-002.02 编辑：`PATCH /api/v1/agents/:id` 只修改草稿配置；已发布版本不受影响。验收：发布 v1 后编辑草稿，v1 的配置快照不变（AT-17）。
- REQ-002.03 复制：`POST /api/v1/agents/:id/copy` 以当前草稿（或指定已发布版本）创建新的 DRAFT，名称加“（副本）”；只能复制自己的 Agent。验收：副本独立编辑互不影响。
- REQ-002.04 删除：`DELETE /api/v1/agents/:id` 仅当从未产生版本且无任何 Run 时允许硬删除；否则返回 409 `AGENT_HAS_HISTORY`（应改为下架）。验收：有版本的 Agent 删除被拒绝。
- REQ-002.05 我的列表：`GET /api/v1/agents?scope=mine&status&keyword&page` 返回本人 Agent（含状态、最新版本、可见性、更新时间）。验收：只返回本人 Agent。
- REQ-002.06 详情：`GET /api/v1/agents/:id` 对 owner 返回完整草稿配置；对其他用户只返回公开信息且仅限 PUBLISHED 的 public Agent，否则 404。验收：他人访问私有 Agent 返回 404。

### REQ-003 发布与版本

- REQ-003.01 提交发布：`POST /api/v1/agents/:id/publish`，完整校验草稿后生成新的不可变版本快照（版本号自增）；public Agent 版本进入待审核（Agent 状态 IN_REVIEW，若已有已发布版本则保持 PUBLISHED 并标记“有版本审核中”）；private Agent 无需审核，版本直接生效（见待确认 1）。异常：已有待审核版本时返回 409 `REVIEW_PENDING`；校验失败返回 400。验收：public 提交后版本状态 PENDING_REVIEW；private 提交后 Agent 状态 PUBLISHED。
- REQ-003.02 审核结果（服务方法）：`approveVersion(versionId, adminId)` → 版本 APPROVED，Agent 当前发布版本指向它，状态 PUBLISHED；`rejectVersion(versionId, adminId, reason)` → 版本 REJECTED，若 Agent 无已发布版本则状态 REJECTED；两者写审计日志。验收：服务级集成测试覆盖首次通过、首次驳回、已发布后新版本被驳回（仍为 PUBLISHED，指向旧版本）。
- REQ-003.03 版本列表：`GET /api/v1/agents/:id/versions` 返回版本号、状态、创建时间、审核意见（owner 可见全部；其他用户仅可见已通过版本的版本号与时间）。验收：权限差异测试。
- REQ-003.04 版本不可变：版本快照创建后任何接口不能修改其配置；数据库层禁止更新 `config` 字段。验收：直接 UPDATE 被拒绝。
- REQ-003.05 工具授权：版本创建时按配置的工具生成版本级工具授权记录。验收：版本授权集合与快照中的 tools 一致。

### REQ-004 下架与上架

- 业务规则：owner 调用 `POST /api/v1/agents/:id/disable` 下架（状态 DISABLED），禁止新任务选用；进行中的 Run 不强制终止（运行中的 Run 按原版本执行完成，见待确认 2）；`POST /api/v1/agents/:id/enable` 恢复到下架前状态；管理员强制下架的 Agent，owner 不能自行上架。历史版本与 Run 不删除。
- 验收条件：下架后可运行判定返回不可运行；管理员下架后 owner 调用 enable 返回 403。

### REQ-005 可运行判定

- 业务规则：`resolveRunnableVersion(agentId, version?, userId)` 返回可执行的版本快照，条件：Agent 非 DISABLED；指定版本（缺省为当前发布版本）状态为 APPROVED（private 直接生效的版本视同 APPROVED）；public 或 owner 为当前用户；所选模型仍可用；所有工具仍启用。
- 异常边界：不满足时返回具体原因码（`AGENT_DISABLED`、`VERSION_NOT_PUBLISHED`、`AGENT_NOT_ACCESSIBLE`、`MODEL_UNAVAILABLE`、`TOOL_DISABLED`）。
- 验收条件：单元/集成测试覆盖禁用、未发布、他人私有、模型下线、工具禁用 5 种情况（FR-02 验收：禁用、未发布或未授权 Agent 不可运行）。

### REQ-006 字典与内置 Agent

- REQ-006.01 分类与标签字典：种子数据提供分类（文本写作、图片生成、代码、数据分析、规划、审核等）与标签；`GET /api/v1/agent-dictionaries` 返回字典。验收：接口返回种子数据。
- REQ-006.02 内置 Agent：种子创建平台账户所有的 public 内置 Agent（规划 Planner、提示词 Prompt、图片 Image、审核 Reviewer、通用写作 Writer），版本已 APPROVED，用于 MVP 演示与预置工作流（[09](../09-workflow-templates/requirements.md)）。验收：种子执行后 5 个内置 Agent 可运行判定通过（模型可用时）。

### REQ-007 页面

- REQ-007.01 我的 Agent `/my/agents`：列表、状态中文标签与颜色、筛选、创建、复制、删除（二次确认）、下架/上架（二次确认）。
- REQ-007.02 Agent 配置 `/my/agents/:id/edit`：分区编辑（基本信息、模型与 Prompt、工具、输入输出 Schema、限制与参考积分、可见性）、保存草稿、提交发布（显示校验错误）、版本历史。
- 异常边界：Loading/Empty/Error/Forbidden 状态；离开未保存页面时提示。
- 验收条件：E2E：创建草稿 → 填写 → 提交发布（private）→ 状态变为已发布 → 版本列表出现 v1 → 编辑草稿后 v1 不变。

## 待确认项

1. 私有 Agent 是否需要审核：PRD §13 写“管理员审核后公开”，假设仅 public 需要审核，private 发布直接生效（仅 owner 可用）。
2. 下架时进行中的 Run：PRD 写“按取消和安全策略处理”，假设不强制取消，按原版本执行完成。
3. 参考积分含义：假设为单次运行的参考预算（市场展示与任务默认预算），不直接作为扣费价格；实际扣费按用量。
4. 分类与标签初始字典内容。
