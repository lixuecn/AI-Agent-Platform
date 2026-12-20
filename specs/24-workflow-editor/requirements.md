# 24 工作流可视化编辑器（P1） — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) FR-12（React Flow 编辑器）、FR-11（P1 条件节点、工具节点、人工审核）、FR-06（加入工作流 P1）、§6（/workflows、/workflows/:id/edit；移动端只读）、§11.1（/workflows、validate、publish）、§11.4（工作流 JSON、白名单映射）、AT-34。

## 目标

让任务发布者在 React Flow 画布上用外部 Agent 能力节点编排自定义工作流，保存草稿、校验、发布不可变版本并调试；P1 增加条件、工具（受控内部能力）与人工审核节点。运行使用冻结的工作流快照，编辑不影响进行中的 Run。

## 用户

任务发布者（编辑自己的工作流）；游客和其他用户不可访问他人私有工作流。

## 范围

- `/workflows` 自定义工作流列表（与 [15](../15-workflow-orchestration/requirements.md) 模板并列）；`/workflows/:id/edit` 编辑器：左侧服务/节点库、中部画布、右侧配置、运行工具栏。
- 画布操作：拖拽、连线、选择、删除、缩放、适应、撤销重做。
- Agent 节点配置：能力、固定版本或候选策略（按能力匹配）、输入输出映射、预算、超时；展示上架与健康状态。
- 新节点类型：Condition、Tool（受控内部能力）、HumanReview。
- 草稿保存、校验、发布版本、调试运行（走正常报价确认）。
- 市场详情「加入工作流」入口。
- 移动端只读。

## 非目标

- 有限反馈循环与自动评估节点（见 [25](../25-evaluation-disputes/requirements.md)）。
- AI 生成工作流（见 [23](../23-planner-dynamic-matching/requirements.md)）。
- 工作流共享/公开市场。

## 需求

### REQ-001 工作流 CRUD 与版本

- 业务规则：`POST /api/v1/workflows` 创建草稿；`GET/PATCH /api/v1/workflows/:id` 读取/更新草稿（乐观锁 `version`，冲突 409）；`POST /workflows/:id/publish` 校验通过后生成不可变 `workflow_versions` 记录，冻结图、各节点服务版本、Schema、价格与权限；仅 owner 可读写。
- 异常边界：发布时有节点引用的服务已暂停/禁用/下架 → 422 并指出节点；草稿超过 50 个节点 → 422。
- 验收条件：编辑、保存、刷新后节点及位置一致；他人访问私有工作流 404；已发布版本内容不可修改。

### REQ-002 校验

- 业务规则：`POST /workflows/:id/validate` 复用 [15](../15-workflow-orchestration/requirements.md) 结构校验器并扩展：唯一开始点、可达终点、悬空边、节点 ID 唯一、分支收敛、依赖环（DAG 禁止任意环）、映射字段路径白名单与类型兼容、数据可在不同服务方间合法共享（下游服务方的数据政策不宽于用户授权）、引用服务可执行；前后端同一套规则（前端即时提示，后端为准）。
- 验收条件：非法图（环、悬空边、多开始点、非法映射、类型不兼容）各有用例并返回定位到节点/边的错误（AT-34）。

### REQ-003 P1 节点类型

- REQ-003.01 Condition：若干分支，条件 = 白名单字段路径 + 运算符（equals、notEquals、contains、exists、gt、lt）+ 字面量；按顺序取第一个满足的分支，必须有默认分支；不执行任意表达式；未选分支上的节点标记 SKIPPED。验收：三种输入分别走不同分支，未选分支节点为 SKIPPED。
- REQ-003.02 Tool：只能选择平台受控内部能力（[04](../04-tool-registry/requirements.md) 工具注册中心中标记为可用于工作流的无外部副作用工具，例如格式转换、文本模板），按工具 Schema 校验输入输出，费用按工具声明计入报价。验收：未授权或有副作用的工具不可选；工具输出可被下游映射。
- REQ-003.03 HumanReview：Run 执行到该节点时节点进入 WAITING_REVIEW、Run 保持 RUNNING 并发出事件；owner 在任务详情批准（继续）或驳回（节点 FAILED，按必需/可选规则处理下游）；超时（默认 24 小时，可配 1–168 小时）按配置处理为驳回。验收：批准后下游继续；超时按驳回处理；非 owner 不能审批。

### REQ-004 运行与隔离

- 业务规则：从已发布版本发起任务，走 [13](../13-job-dispatch/requirements.md) 报价确认与 [15](../15-workflow-orchestration/requirements.md) 编排器；Run 绑定 `workflow_version_id`；编辑草稿或发布新版本不影响进行中的 Run。
- 验收条件：运行中发布新版本，旧 Run 继续按旧版本执行并完成（AT-34）。

### REQ-005 编辑器页面

- 业务规则：节点卡片显示服务名、版本、报价、健康状态；运行图颜色与状态文字来自真实事件，未知进度显示不确定状态；撤销重做至少 50 步；移动端只读；loading/empty/error/forbidden 状态完整。
- 验收条件：E2E：从市场详情加入工作流 → 连线两个 Agent 节点与一个 Condition → 校验 → 发布 → 报价确认 → 运行完成。

## 待确认项

1. HumanReview 状态（Node Run 增加 WAITING_REVIEW）为 PRD §4.4 之外的扩展，假设采用。
2. 撤销重做依赖 zundo（Zustand 中间件），需确认引入。
3. 节点上限 50 为假设值。
