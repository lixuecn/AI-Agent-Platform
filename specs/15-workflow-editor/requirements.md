# 15 工作流可视化编辑器（P1） — 需求

来源：[PRD](../../docs/AI-Agent-Platform-PRD.md) FR-08（P1 编辑器、节点类型、校验、执行引擎条件路由）、FR-03（添加到工作流）、§6（/workflows、/workflows/:id/edit；移动端只读）、§9（/workflows、PATCH、validate、publish）、§9.3、AT-17。

## 目标

让用户用 React Flow 画布创建、校验、发布和调试自定义工作流，并支持条件分支、工具节点与人工审核节点。

## 用户

普通用户 / Agent 开发者（创建自定义工作流）。

## 范围

- 自定义工作流 CRUD、草稿保存、校验、发布版本、调试运行。
- 编辑器：节点库、画布、配置面板；添加、移动、连线、选中、删除、缩放、适应视口、撤销/重做。
- 节点类型扩展：Condition、Tool、Human Review（按权限开放）。
- 引擎扩展：条件路由（未选分支跳过）、工具节点执行、人工审核暂停与恢复。
- 市场“添加到工作流”。

## 非目标

- 评审反馈有限循环结构（见 [16-quality-evaluation](../16-quality-evaluation/requirements.md)）。
- 预置模板与只读运行图（已在 [09](../09-workflow-templates/requirements.md) 交付，本目录复用）。

## 需求

### REQ-001 工作流管理接口

- REQ-001.01 创建与列表：`POST /api/v1/workflows {name, description, fromTemplateId?}` 创建 DRAFT（可从内置模板复制）；`GET /api/v1/workflows` 返回内置模板与本人工作流。验收：从模板复制后的草稿图与模板一致且可独立编辑。
- REQ-001.02 保存草稿：`PATCH /api/v1/workflows/:id {draftGraph, expectedRevision}`；使用乐观锁（revision），冲突返回 409 `VERSION_CONFLICT`；草稿允许不合法（保存时只做 schema 级校验）。验收：两个标签页先后保存，后者收到 409。
- REQ-001.03 校验：`POST /api/v1/workflows/:id/validate` 对草稿执行完整校验（[09 REQ-001.02](../09-workflow-templates/requirements.md) 全部规则 + 本目录新增规则），返回问题列表。
- REQ-001.04 发布：`POST /api/v1/workflows/:id/publish` 校验通过后生成不可变新版本；非法工作流不可发布（返回问题列表）。验收：含环或悬空边的草稿发布失败；发布后修改草稿不影响已发布版本与已启动 Run（AT-17）。
- REQ-001.05 调试运行：`POST /api/v1/workflows/:id/test {input, budgetCredits}` 以草稿创建调试 Run（规则同 [07 REQ-007](../07-job-execution/requirements.md)，配置快照存入 Run）。
- REQ-001.06 删除/归档：从未发布的草稿可删除；已发布的只能归档（不再用于新任务，历史保留）。

### REQ-002 编辑器

- REQ-002.01 布局：左侧节点库（按类型分组，Agent 节点可搜索本人与公开可运行 Agent）、中间画布、右侧所选节点配置面板。
- REQ-002.02 操作：拖入添加、拖动移动、拖拽连线、点击/框选选中、Delete 键删除、缩放、适应视口、撤销/重做（Ctrl/Cmd+Z、Shift+Ctrl/Cmd+Z，≥ 50 步）、自动保存草稿（停止编辑 3 秒后）与手动保存。
- REQ-002.03 节点配置：Agent 节点绑定 Agent 与版本、输入映射（下拉选择上游字段或填写字面量）、执行限制；Condition、Tool、Human Review 节点配置见 REQ-003。
- REQ-002.04 校验反馈：校验问题在画布中高亮对应节点/边并在问题面板列出，点击问题定位到节点。
- REQ-002.05 编辑态与运行态隔离：编辑器只编辑草稿；调试运行的状态在独立面板（复用 09 只读运行图）展示，节点颜色与边动画由实际事件驱动。
- REQ-002.06 移动端：宽度 < 768 px 时只读查看，不提供编辑。
- 验收条件：E2E：创建工作流 → 拖入 Start、两个 Agent、End 并连线 → 撤销一次连线再重做 → 校验通过 → 发布 v1 → 调试运行成功（模拟模型）。

### REQ-003 高级节点

- REQ-003.01 Condition：配置若干分支，每个分支条件 = 字段路径（受限映射）+ 运算符（equals、notEquals、contains、exists、gt、lt）+ 字面量，按顺序取第一个满足的分支，必须有默认分支；不执行任意表达式。执行时未选择的分支上的节点标记 SKIPPED（PRD §4.4）。验收：条件为真时只执行真分支，另一分支节点 SKIPPED。
- REQ-003.02 Tool：直接调用一个已启用工具，参数来自输入映射；只能选择当前用户可用、且风险等级不为 HIGH 的工具（HIGH 需管理员启用并授权，见 [19](../19-mcp-tools/requirements.md)）；经工具网关执行与计费。验收：选择未授权工具时校验失败。
- REQ-003.03 Human Review：执行到该节点时暂停，任务所有者在任务详情看到待审核内容（上游输出摘要），可“通过”（继续）或“驳回”（节点失败，Run FAILED，或走配置的驳回分支）；等待超过 `HUMAN_REVIEW_TIMEOUT_HOURS`（默认 72）自动驳回；等待期间不占用 Worker（释放租约）。验收：暂停期间 Worker 无进行中的任务；通过后从该节点继续，已完成节点不重复执行。
- REQ-003.04 权限：高级节点仅对 DEVELOPER 角色开放（PRD“高级节点根据权限开放”）。

### REQ-004 新增校验规则

- 输入输出类型：映射引用的上游字段在上游 Agent 输出 schema 中存在（有 schema 时）；Condition 必须有默认分支且分支出边与配置一致；分支汇聚：Condition 分支汇聚到 Merge 时，Merge 只等待实际被选择的分支；Tool 节点参数满足工具 inputSchema（字面量部分）；Human Review 不能位于并行分支内（见待确认 2）。
- 验收条件：每条规则有反例单元测试。

### REQ-005 添加到工作流

- 市场 Agent 详情页“添加到工作流”：选择本人的一个草稿工作流（或新建），在画布中新增该 Agent 节点（未连线），跳转编辑器。
- 验收条件：E2E 从市场添加后编辑器中出现该 Agent 节点。

## 待确认项

1. **状态机扩展**：人工审核暂停需要新的状态（建议 Run 增加 `WAITING`、Node Run 增加 `WAITING_REVIEW`），PRD §4.4 未定义，需确认。
2. 人工审核节点是否允许出现在并行分支内（假设不允许，避免部分暂停的复杂度）；超时时长 72 小时。
3. 自定义工作流是否可公开给其他用户使用（PRD 未说明，假设仅本人可用）。
