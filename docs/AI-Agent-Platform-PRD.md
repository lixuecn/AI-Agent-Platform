# AI Agent 多智能体任务调度与可视化协作平台 — 产品需求文档（PRD）

| 项目 | 内容 |
| --- | --- |
| 产品名称 | Agent Studio（暂定） |
| 文档版本 | V1.0 |
| 文档日期 | 2026-12-18 |
| 文档状态 | 需求初稿，待评审 |
| 产品形态 | Web2 AI 智能体开放平台 / SaaS |
| 目标读者 | 产品、前端、后端、AI 工程师、UI 设计及测试人员 |

> 编制说明：基于 Aladdin Protocol 视频的前期画面分析，以及后续关于去除 Web3、Agent 服务、React Flow 和 BullMQ 的讨论整理。本文为改造后的建议性需求，不是原视频系统的实测规格。原视频语音未可靠确认，业务规则、指标、技术选型及排期均需评审后定稿。

## 1. 项目背景与目标

### 1.1 产品定位

构建一个支持智能体创建、能力注册、任务发布、自动匹配、多 Agent 协作、工作流编排、执行过程可视化、成果交付和用量管理的 AI 平台。

用户以自然语言提交需求，选择已有 Agent 或自动匹配合适的智能体，由平台调度执行一个或多个任务，最终获得文本、图片、代码、报告等成果。开发者可以在无需独立部署每个 Agent 的情况下，通过模型、Prompt、工具和知识库配置创建智能体。

### 1.2 目标

- 低门槛创建、测试、发布和复用 Agent。
- 让 AI 任务从发布到交付形成可追踪、可恢复的业务闭环。
- 支持串行、并行和有限循环的多 Agent 协作。
- 实时呈现节点状态、工具调用、运行日志和产物。
- 通过积分、用量统计与服务质量管理控制执行成本。
- 保留视频中的 Agent 网络图、虚拟办公室等特色表现，使用独立设计，不直接复制原系统界面。


## 2. 用户角色与权限

| 角色 | 功能权限 | 数据范围 |
| --- | --- | --- |
| 游客 | 浏览公开 Agent、查看登录入口 | 仅公开介绍 |
| 普通用户 | 创建任务、运行 Agent、查看结果、验收、评分、查看积分 | 自己的任务与账户 |
| Agent 开发者 | 普通用户权限，加创建、调试、发布、下架自有 Agent | 自有 Agent 配置和授权的运行摘要 |
| 管理员 | 审核发布、上下架、处理争议、调整积分、查看运行监控 | 授权管理范围；敏感内容访问需审计 |

同一用户可以兼具普通用户和开发者身份。Agent 配置作者不应默认获得其他用户的任务私密输入、完整输出或密钥。后台接口必须校验归属与权限，不能仅依靠前端隐藏按钮。

## 3. 版本范围与优先级

| 优先级 | 范围 | 交付目标 |
| --- | --- | --- |
| P0 / MVP | 账户、内置 Agent、任务管理、异步执行、基础多 Agent 串行/并行、运行详情、结果、积分、基础管理 | 完整运行闭环 |
| P1 / 增强 | React Flow 编辑器、条件分支、质量评估/有限反馈循环、知识库、MCP、争议、完整看板 | 可复用复杂 AI 流程 |
| P2 / 扩展 | 外部 Agent 接入、全局关系图、像素办公室、长期记忆、社区 | 开放生态与可视化体验 |

MVP 可提供预置工作流模板和只读流程视图，不必一开始开发完整拖拽编辑器。真实大模型接入是 P0；模拟执行只用于本地开发、测试或演示，必须明确标示模拟状态。

## 4. 核心业务流程

### 4.1 用户发布与执行任务

```mermaid
flowchart TD
  A[用户登录] --> B[选择 Agent 或工作流 / 自动匹配]
  B --> C[填写需求、附件及预算]
  C --> D{权限、参数、额度校验}
  D -->|不通过| E[提示并修改]
  E --> C
  D -->|通过| F[创建任务和积分冻结记录]
  F --> G[通过 Outbox 投递 BullMQ]
  G --> H[Worker 获取任务]
  H --> I[Agent Runtime / LangGraph 执行]
  I --> J[实时事件与产物落库]
  J --> K{执行成功?}
  K -->|否| L{允许重试?}
  L -->|是| H
  L -->|否| M[失败终止，解冻未消费积分]
  K -->|是| N[待验收]
  N -->|通过| O[结算、归档、评价]
  N -->|不通过| P[有限重做或人工审核]
  P -->|重做| G
  P -->|审核完成| O
```

### 4.2 Agent 发布流程

草稿创建 → 模型/Prompt/工具配置 → 参数校验 → 调试运行 → 提交审核 → 发布版本 → 市场展示 → 被任务调度 → 查看统计 → 更新版本或下架。

- 新配置保存为草稿；已发布版本不可直接覆盖。
- 更新后重新发布新版本；历史任务绑定执行时的版本快照。
- 下架后禁止新任务选用，既有运行按取消和安全策略处理。

### 4.3 使用案例：生成一张卡通小猫图片

1. 用户描述图片的主题、风格、尺寸和预算。
2. Planner Agent 提取需求，规划提示词优化、图片生成、质量检查三个步骤。
3. Prompt Agent 输出结构化提示词。
4. Image Agent 调用平台授权的图片生成工具并保存文件。
5. Reviewer Agent 检查输出是否符合需求；不符合时在预算及重试上限内修改。
6. 用户在任务详情看到图片预览、下载入口、各节点状态和实际积分消费。
7. 验收后完成结算。若不满意可按规则发起重做或审核。

### 4.4 状态机

| 对象 | 状态 | 转移规则 |
| --- | --- | --- |
| Agent | DRAFT、IN_REVIEW、PUBLISHED、REJECTED、DISABLED | 草稿审核后发布；发布版本独立保存；下架不删除历史 |
| Job（用户任务） | DRAFT、QUEUED、RUNNING、REVIEWING、COMPLETED、FAILED、CANCELLED、DISPUTED | 服务端按事件推进；运行完成进入待验收；失败/取消终态不允许重复执行，重做产生新 Run |
| Run（执行实例） | QUEUED、RUNNING、RETRY_WAIT、SUCCEEDED、FAILED、CANCEL_REQUESTED、CANCELLED | 暂时性异常有限重试；取消请求采用协作式停止；终态必须持久化 |
| Node Run | PENDING、RUNNING、SUCCEEDED、FAILED、SKIPPED、CANCELLED | 依赖满足后执行；分支未选择则跳过 |
| 积分冻结 | HELD、SETTLED、RELEASED | 同一冻结最终只能结算或释放一次，可按已消耗部分结算后释放余额 |

前端展示用户友好的中文状态。队列内部状态与业务状态分开，不直接以 BullMQ 状态代替 Job 状态。待验收期限、自动验收策略由产品确定；默认 MVP 不自动验收。

## 5. 详细功能需求

### FR-01 用户认证与个人中心（P0）

- 邮箱注册、登录、退出、找回密码；第三方登录 P1。
- 展示昵称、头像、用户角色、可用积分。
- 修改个人资料；查看自己的 Agent、任务和使用记录。
- 管理员可停用违规账号；关键操作保留审计记录。
- 验收：未登录不能运行任务；普通用户无法通过替换资源 ID 获取其他用户的任务；密码不明文存储。

### FR-02 Agent 创建与管理（P0）

| 配置字段 | 必填 | 规则 |
| --- | --- | --- |
| 名称、简介 | 是 | 长度及内容校验 |
| 分类、能力标签 | 是 | 从维护字典中选择，可多选标签 |
| 头像 | 否 | 上传或默认图标 |
| 模型供应商、模型 ID | 是 | 从平台可用模型选项中选择 |
| System Prompt | 是 | 定义角色、目标、输出限制 |
| Temperature、Max Tokens | 否 | 使用模型支持的配置范围 |
| 输入/输出 Schema | 否 | 按 JSON Schema 校验；流程使用时按需必填 |
| 工具列表 | 否 | 从授权工具注册中心选择 |
| 知识库 | 否 | P1，权限校验 |
| 最大执行步数、超时 | 是 | 系统默认值与平台上限 |
| 价格/积分预算规则 | 是 | 非负整数；由平台成本策略限制 |
| 可见性 | 是 | private / public |
| 自动接单 | 否 | 公开且健康的 Agent 可选 |
| 版本 | 系统生成 | 发布时冻结快照 |

支持列表筛选、创建、复制、编辑草稿、删除无历史草稿、调试、发布审核、下架与版本查看。调试调用真实模型，拥有独立 Run 及费用规则；测试模式不得误作正式任务交付。

验收：创建两个不同 Prompt 的 Agent 可以使用同一个执行引擎运行；编辑草稿不改变已发布任务配置；禁用、未发布或未授权 Agent 不可运行。

### FR-03 Agent 市场与匹配（P0）

- 公开卡片展示名称、描述、标签、评分、成功率、参考积分、在线状态。
- 支持名称搜索、分类与标签筛选、分页、价格排序。
- 详情展示能力、使用示例、作者信息、版本、评价记录。
- 支持直接运行、添加到工作流、收藏（P1）。
- 自动匹配 MVP：先过滤已发布、权限满足、健康、能力及预算合格的 Agent，再按标签匹配和历史质量排序。
- 无匹配时提示用户手动选择或修改需求；不得编造可用 Agent。
- P1：语义向量检索、智能路由、负载和质量综合排序。

验收：筛选与详情数据一致；私有 Agent 不出现在其他用户市场；自动匹配不超预算且返回匹配依据。

### FR-04 任务中心 Jobs（P0）

- 创建任务：标题、描述、类别、附件、执行方式（指定 Agent / 自动匹配 / 预置工作流）、预算、输出要求。
- 创建前展示预算估算、任务配额及附件权限；确认后冻结积分并入队。
- 我的任务支持关键词、状态、日期筛选和分页。
- 详情显示任务 ID、执行版本、状态、开始/结束时间、实际用量、费用、执行节点、日志、产物。
- 运行中可请求取消；完成后可验收、评价；失败后可查看错误摘要及重新提交。
- 重跑保留原记录，新建 Run；不得覆盖已交付成果。
- 上传附件时校验文件类型、大小和归属，链接需授权。

验收：任务提交后快速返回 ID；页面刷新、退出后任务仍可执行；失败/取消/重试均有记录；同一幂等请求不会重复创建任务或冻结积分。

### FR-05 Agent Runtime（P0）

统一运行时采用配置驱动，不为每个内置 Agent 单独启动容器。

运行步骤：
1. 根据 Agent ID 和版本加载不可变配置。
2. 解析输入并校验模型、工具、知识库及用户权限。
3. 检查任务预算、Token 限制、步数、超时。
4. Agent Factory 创建模型客户端和本次运行授权工具集合。
5. 执行 LLM → Tool Calling → 工具返回 → LLM 的循环。
6. 达到目标时生成结构化结果；达到限制或不可恢复异常时安全终止。
7. 持久化产物、用量和结构化事件。

必须实现模型适配器、工具注册中心、执行限制、取消信号、错误分类、用量记录。密钥由服务端管理，前端与 Agent 配置仅保存凭据引用。

运行配置示例：
```json
{
  "agentId": "agent_image_01",
  "version": 1,
  "name": "图片生成 Agent",
  "model": {"provider": "configured-provider", "id": "configured-model"},
  "systemPrompt": "根据用户需求生成符合指定风格的图片。",
  "tools": ["image.generate"],
  "limits": {"maxSteps": 10, "timeoutMs": 120000, "maxOutputTokens": 2048},
  "visibility": "public"
}
```

验收：真实模型调用能生成结果；工具未授权或参数不合法时拒绝执行；达到运行限制时停止并返回可理解的错误；日志不暴露模型密钥、私人数据或隐含推理过程。

### FR-06 工具中心与 MCP（P0/P1）

- P0：预置工具（图片生成或文件生成、内部业务查询），统一工具定义：ID、版本、描述、输入/输出 Schema、权限、超时、调用成本。
- 工具注册中心解析 ID；执行层校验租户授权、参数、敏感操作审批与限额。
- P1：MCP Server 注册、测试连接、工具发现、启停、授权、版本管理；工具描述与结果视为不可信外部输入。
- 高风险工具（发送邮件、写数据库、运行代码等）默认关闭；需显式授权，必要时人工确认。
- 代码运行采用隔离沙箱，限制 CPU、内存、执行时间、网络及文件访问。

验收：普通用户不能通过 Prompt 取得未授权工具；取消后不再发起新工具调用；具有外部副作用的调用有去重/核对策略。

### FR-07 异步任务队列（P0）

- 基于 Redis + BullMQ，API 作为 Producer，独立 Worker 消费。
- 初期使用 `agent-jobs` 与 `workflow-jobs`；后续按资源和负载拆分图片、知识库等队列。
- 队列只传任务 ID、Run ID、版本等必要标识，避免携带密钥和长文本。
- 失败按可重试/不可重试分类；指数退避；建议最多 3 次执行尝试（含首次），不得无条件重复有副作用操作。
- 控制 Worker 并发及模型供应商速率限制；每用户和组织设置额度。
- Worker 异常时恢复任务；利用检查点与幂等键避免重复产物、积分扣费或工具副作用。
- 支持超时、取消信号、任务告警、失败记录及管理端受控重试。

验收：批量提交时并发不超过配置；Worker 中断后任务可恢复或进入可解释终态；失败不会无限重试；队列重复投递不会重复结算。

### FR-08 多 Agent 工作流（P0/P1）

P0：内置串行和并行汇总模板，后端执行节点依赖，前端只读状态。P1：基于 React Flow 的可视化编辑器。

节点类型：Start、Agent、Tool、Condition、Parallel、Merge、Human Review、End。MVP 仅支持 Start、Agent、Parallel/Merge、End。高级节点根据权限开放。

编辑器需求：
- 左侧节点库、中心画布、右侧节点配置面板。
- 添加、移动、连线、选中、删除、缩放、适应视口、撤销/重做。
- 节点绑定 Agent 版本、输入输出映射、执行限制。
- 保存草稿、校验、发布版本、调试运行。
- 校验唯一开始点、至少一个可达结束点、悬空边、重复 ID、输入输出类型、权限、分支汇聚和预算。
- 普通 DAG 禁止循环；评审反馈循环须通过显式有限重试结构建模。
- 运行态与编辑态隔离；节点颜色、边动画、日志由实际事件驱动。

执行引擎：LangGraph.js 根据版本化工作流定义构建执行图，维护共享 State，支持上下游输出传递、独立节点并行、检查点及条件路由。BullMQ 负责整次 Run 的入队、并发和重试，不重复承担同一工作流内部的节点调度。

验收：三个串行节点按照依赖执行，两个独立节点可并行且汇总等待依赖；非法工作流不可发布；刷新恢复运行图；编辑中的节点配置不影响已启动 Run。

### FR-09 实时执行事件、日志及产物（P0）

- SSE 单向推送任务运行状态、模型输出片段、节点及工具状态、用量、产物。
- 对高频输出做批量合并；日志仅显示可公开的执行摘要、调用状态及工具结果，不展示模型隐藏推理。
- 每个 Run 内事件具有递增序号，客户端去重；重连使用 Last-Event-ID 或游标补齐历史，再接续实时流。
- 产物存对象存储；数据库记录类型、名称、大小、哈希及权限。
- 支持文本/Markdown（安全渲染）、图片、代码、文件预览或下载；所有外部文件内容视为不可信。
- 对未知进度不显示伪造百分比，可使用已完成节点数或不确定进度提示。

验收：断网重连后状态一致且无重复展示；日志可按节点筛选；无权用户不可订阅 SSE 或下载产物。

### FR-10 积分账户与用量（P0）

- MVP 使用平台发放的虚拟积分，不可提现、不可转让；默认不接真实支付。
- 账户中心展示可用积分、冻结积分、累计消费、流水历史，以及按模型/任务的用量。
- 创建任务先冻结预算，运行期间记录真实模型 Token、图片次数、外部工具消耗等；达到预算停止后续执行。
- 结算：实际有效消费从冻结预算扣除，剩余解冻；平台故障产生的费用默认由平台承担（待评审）。
- 取消、失败、重做按已确认的费用规则计费；不得因重复事件反复扣除。
- 积分流水采用整数最小单位和不可覆盖的追加记录，使用数据库事务、唯一业务键和并发约束；调整通过冲正/补偿记录。
- 管理端可限额发放、查看及处理异常流水，保留理由和操作人。

定价示例（仅产品设计）：文本 Agent 按模型 Token 计量，图片按生成次数计量，工具按调用计量或固定积分。需保存价格版本；任务提交时展示参考预算，不构成真实货币报价。

验收：并发任务不能超额冻结；重复结算只生效一次；失败后剩余冻结积分释放；账户余额与流水可对账。

### FR-11 成果验收、质量评估与信用（P0/P1）

- P0：成果提交后进入待验收；用户选择通过或提出不通过原因；人工处理重做申请。
- 质量评估 P1：格式/产物完整性程序校验 → 独立评估 Agent → 用户确认。
- 评分维度：需求匹配、完整性、准确性、技术验证结果。评估结果说明依据，不作为资金或处罚的唯一依据。
- 支持配置重做次数与预算上限；超出限制进入人工处理。
- 信用统计：成功率、平均耗时、有效评价数和星级，明确统计窗口及有效样本；样本不足显示暂无可信评分。
- 争议 P1：提交证据、问题描述、管理员处理、有限重做或按规则退积分；保留记录。

验收：不通过原因可追踪；同一任务同一用户只能提交一份有效评分（支持按规则更新）；AI 自评不自动改变已确认积分流水。

### FR-12 知识库与记忆（P1/P2）

- P1 知识库：创建知识库，上传 PDF、Markdown、TXT 等，异步解析、分块、Embedding、向量化索引，显示处理状态、错误及重试入口。
- 支持检索测试、Top K 配置、引用原文及删除/重建索引。
- 为 Agent 授权知识库；查询与检索必须执行租户及文档 ACL 校验。
- 当前 Run 上下文和工作流 State 为短期记忆；长期记忆 P2，支持用户授权、查看、删除和保留期限。
- 文档删除后同步清理索引和引用缓存；文档中的文本不得被当作系统指令。

验收：同一问题从授权知识库获取相关来源；未授权文档不能通过向量搜索穿透访问权限；重新索引状态可观察。

### FR-13 Dashboard（P0/P1）

- P0：我的 Agent 数、任务数、排队/运行/成功/失败状态、积分消耗和最近任务。
- P1：趋势图、Agent 成功率、平均耗时与 P95、模型 Token 用量、费用排行、队列负载。
- 数据可按日期、Agent 和模型筛选；用户只看有权限的数据。
- 成功率 = 成功终态 Run 数 / 已终止 Run 数（取消是否计入分母需在指标定义中明确，本稿建议排除用户取消）；无分母时显示暂无数据。
- 统计数据库中的实际运行、积分流水，不使用写死值。

验收：时间范围和筛选生效；卡片数字可追溯到对应记录；成功率口径在界面中可查。

### FR-14 Agent 关系网络（P2）

- 全局网络展示 Agent 节点，以及实际任务协作、调用或用户配置的关联边。
- 支持筛选分类、状态、时间窗口、缩放、平移、点击详情。
- 区分设计依赖、实际调用、技能相似度等关系类型，不将相似度误展示为实际调用。
- 在线、忙碌、离线由执行和服务健康事件计算；大规模数据按需聚合。
- 建议 AntV G6，必要时探索 Three.js；与 React Flow 工作流编辑器分开。

验收：实际协作发生后关系边可追溯；私有 Agent 和无权任务关系不可见。

### FR-15 像素风虚拟办公室（P2）

- 使用原创像素场景及角色素材，每个 Agent 映射为虚拟角色。
- 空闲、执行、协作、等待审核、异常等显示状态由 Run/Node Run 事件驱动。
- 点击角色查看授权的当前任务、运行摘要、进度、产物。
- 角色移动、站立和工作动画支持低性能/减少动画模式。
- 使用 Phaser.js 或 PixiJS；不开发游戏经济、战斗、复杂寻路等无关功能。
- 同一 Agent 有多个并发 Run 时展示正在处理的任务数量及汇总状态。

验收：任务运行期间角色状态变化与执行记录一致；页面断线恢复后重新同步，不播放虚假协作动画。

### FR-16 管理后台（P0/P1）

- P0：用户管理、Agent 基础审核/下架、任务和 Run 查询、积分流水及调整、错误告警。
- P1：模型可用性和价格版本、工具授权、队列监控、争议处理、违规记录。
- 可接 Bull Board 用于队列技术运维，必须独立管理员认证及授权。
- 对手动重试、禁用 Agent、积分调整、权限变更记录操作者、时间、原因与结果。
- 日志展示脱敏，不直接显示 API Key、完整私密 Prompt 或用户附件。

### FR-17 外部 Agent 接入（P2）

- 在内置 Agent 之外，允许开发者注册经过审核的外部 HTTP 或 A2A 兼容服务。
- 注册信息：名称、能力、Endpoint、协议版本、凭据引用、超时、健康检查、输入输出 Schema。
- 平台通过适配层统一 Run 请求、结果、状态事件、异步回调及用量记录；不要求第三方使用指定 Agent 框架。
- 执行请求包含唯一 Run ID 与幂等键；回调签名验证、防重放；网络访问须通过受限出口、域名/IP 策略与 SSRF 防护。
- 外部服务失败时按协议分类处理；协议未确认可安全重试的副作用操作不得自动重放。
- MVP 不开放用户填写任意 Endpoint，也不把“部署”定义为替用户启动容器。

## 6. 页面与交互范围

| 页面 | 路由建议 | 功能 | 优先级 |
| --- | --- | --- | --- |
| 首页 | / | 产品入口、热门 Agent、登录 | P0 |
| 登录 / 注册 | /login、/register | 用户认证 | P0 |
| 工作台 | /dashboard | 我的任务及统计 | P0 |
| Agent 市场 | /agents | 筛选、搜索、详情入口 | P0 |
| Agent 详情 | /agents/:id | 能力、评分、试用、运行 | P0 |
| 我的 Agent | /my/agents | 创建、编辑、发布、下架 | P0 |
| Agent 配置 | /my/agents/:id/edit | Prompt、模型、工具、调试 | P0 |
| 任务中心 | /jobs | 任务列表和状态筛选 | P0 |
| 发布任务 | /jobs/new | 需求、执行方式、预算 | P0 |
| 任务详情 | /jobs/:id | 运行图、日志、成果、验收 | P0 |
| 执行详情 | /runs/:id | 运行记录、节点、用量 | P0 |
| 积分账户 | /account/credits | 余额、冻结、流水 | P0 |
| 个人设置 | /account/profile | 资料、账号安全 | P0 |
| 工作流中心 | /workflows | 预置模板 P0；自定义 P1 | P0/P1 |
| 工作流编辑器 | /workflows/:id/edit | React Flow 画布 | P1 |
| 知识库 | /knowledge | 文档、索引、检索 | P1 |
| 工具 / MCP | /tools | 工具管理与授权 | P1 |
| 争议中心 | /disputes | 申请、跟踪处理 | P1 |
| 网络图 | /network | 全局 Agent 协作关系 | P2 |
| 虚拟办公室 | /office | 像素化实时状态 | P2 |
| 管理后台 | /admin/* | 审核、用户、积分、运行监控 | P0/P1 |

交互要求：桌面优先；登录、任务详情和市场支持移动端基础适配；流程编辑器移动端支持只读查看。各数据页具备 Loading、Empty、Error、无权限状态，危险操作需确认，提交按钮具备防重复提交。导航统一中文标签，必要时使用 Agent、Job、Run 等工程术语。

## 7. 技术方案建议

### 7.1 总体选型

考虑偏前端全栈开发背景，建议第一版采用全 TypeScript 技术栈和模块化单体业务服务 + 独立 Worker；未来如有 Python 特有模型或算法需求，再增加 FastAPI 独立服务。

| 层 | 技术 | 职责 |
| --- | --- | --- |
| 前端 | React + TypeScript + Vite | Web UI |
| UI | Ant Design 或 shadcn/ui（二选一） | 业务组件 |
| 状态/接口 | Zustand + TanStack Query | 本地 UI 状态、服务端状态 |
| 表单 | React Hook Form + Zod | 配置和参数校验 |
| 工作流 | React Flow（@xyflow/react） | 节点与连接编辑、运行状态 |
| 图表/关系图 | ECharts / AntV G6 | Dashboard、全局协作网络 |
| 虚拟办公室 | Phaser.js | 2D 场景及动画 |
| 后端 | NestJS | 认证、业务规则、API、SSE |
| Agent 运行时 | LangChain.js / LangGraph.js + 模型 SDK | 工具调用、执行图、状态 |
| 队列 | Redis + BullMQ | 后台排队、限流、重试 |
| 数据库 | PostgreSQL + Prisma | 业务数据、版本、积分流水 |
| 向量检索 | pgvector（P1） | RAG |
| 文件存储 | S3 兼容对象存储 | 输入附件与生成产物 |
| 工具接入 | MCP（P1），HTTP / A2A 适配（P2） | 扩展能力 |
| 实时通信 | SSE 为主，WebSocket 按需 | 单向事件推送；复杂双向互动 |
| 可观测性 | 结构化日志、Tracing、指标监控 | 稳定性、费用及故障追踪 |
| 部署 | Docker Compose、反向代理、CI/CD | 开发/测试/部署 |

具体版本、模型供应商、限额和第三方服务费用在实施时确认；本文不锁定版本号。

### 7.2 系统架构

```mermaid
flowchart TD
  UI[React Web / React Flow] --> API[NestJS API / Auth / RBAC]
  API --> PG[(PostgreSQL)]
  API --> OUT[Transactional Outbox]
  OUT --> Q[(Redis + BullMQ)]
  Q --> W[独立 Worker]
  W --> RT[Agent Runtime / LangGraph.js]
  RT --> LLM[LLM Provider Adapter]
  RT --> TOOLS[Tool Registry / MCP]
  RT --> KB[(RAG / pgvector)]
  RT --> OBJ[(对象存储)]
  W --> PG
  W --> EVT[持久化 Run Events / 实时通知]
  EVT --> API
  API -->|SSE| UI
```

### 7.3 核心组件职责

- React Flow：负责画布、节点连接、自定义节点、编辑体验、运行状态展示；不负责执行 AI。
- NestJS：负责认证授权、资源管理、业务状态、积分规则、API 与 SSE。
- BullMQ：负责任务异步入队、分配 Worker、并发、重试；不负责模型决策及工作流内部逻辑。
- LangGraph.js：负责 Run 内部图执行、分支、共享状态、检查点和 Agent 协作。
- LLM：产生模型输出并选择工具；执行权限由 Runtime 强制判断。
- PostgreSQL：任务、Agent 版本、结果元数据、积分和事件的业务事实来源。
- Redis：队列及短期缓存，不作为积分唯一事实来源。

任务派发一致性：在同一数据库事务中创建 Job、Run、积分冻结和 Outbox 事件；后台派发器可靠投递 BullMQ。重复投递时使用 Run ID 和数据库幂等约束去重；Worker 只在取得有效运行租约后处理任务。

### 7.4 代码组织建议

```text
agent-studio/
├── apps/
│   ├── web/                 # React
│   ├── api/                 # NestJS
│   └── worker/              # BullMQ Worker
├── packages/
│   ├── agent-runtime/       # Factory, executor, model adapters
│   ├── workflow-engine/     # LangGraph.js, state, graph compiler
│   ├── tools/               # 工具注册、MCP adapter
│   ├── contracts/           # DTO, schemas, event types
│   └── database/            # Prisma schema, repositories
├── infra/
│   └── docker-compose.yml
└── docs/
    ├── PRD.md
    ├── API.md
    └── ADR/
```

## 8. 数据库需求（逻辑模型）

| 表名 | 主要字段 | 说明 |
| --- | --- | --- |
| users | id, email, password_hash, role/status, created_at | 用户 |
| agents | id, owner_id, name, visibility, status, published_version_id | Agent 主记录 |
| agent_versions | id, agent_id, version, config_json, created_at | 不可变执行配置快照 |
| tools | id, name, version, schema_json, status | 工具定义 |
| agent_tool_grants | agent_version_id, tool_id, scope_json | 版本工具权限 |
| workflows | id, owner_id, name, status | 工作流 |
| workflow_versions | id, workflow_id, version, graph_json | 节点、边、坐标、配置 |
| jobs | id, owner_id, title, description, budget, status, created_at | 用户业务任务 |
| runs | id, job_id, attempt_group, agent_version_id/workflow_version_id, status, input_ref, output_ref, started_at, finished_at | 执行实例 |
| node_runs | id, run_id, node_id, agent_version_id, attempt, status, output_ref | 节点执行 |
| tool_calls | id, node_run_id, tool_id, idempotency_key, status, usage | 工具调用、脱敏摘要 |
| run_events | run_id, seq, event_type, payload_json, created_at | 持久化事件 |
| artifacts | id, run_id, owner_id, storage_key, type, size, hash | 成果及附件元数据 |
| credit_accounts | user_id, available, held, updated_at | 积分账户 |
| credit_holds | id, job_id, run_id, amount, status | 预算冻结 |
| credit_ledger | id, account_id, business_key, delta_available, delta_held, type, created_at | 不可覆盖积分流水 |
| usage_records | id, run_id, node_run_id, provider, model, input_tokens, output_tokens, units, price_version | 真实调用计量 |
| outbox_events | id, aggregate_id, type, payload, status, retry_count | 可靠投递 |
| reviews | id, job_id, reviewer_id, rating, content | 用户评价 |
| disputes | id, job_id, reason, status, resolution | P1 争议 |
| knowledge_bases / documents / chunks | owner_id, acl, status, embedding 等 | P1 知识库 |
| audit_logs | actor_id, action, resource_id, metadata, created_at | 管理操作审计 |

数据库约束：
- `agent_versions(agent_id, version)`、`workflow_versions(workflow_id, version)` 唯一。
- `run_events(run_id, seq)`、`credit_ledger(business_key)` 唯一。
- 所有资源使用不可预测 ID，并通过 owner/ACL 校验访问；外键用于保持引用完整性。
- Run 必须固定一种执行定义（单 Agent 版本或工作流版本）；其 Node Run 固定实际 Agent 版本。
- 大文本、图片及文件避免直接进入队列或高频事件，存储引用即可。
- 历史运行和流水不可因 Agent 删除而级联丢失。

## 9. API 接口需求

统一前缀 `/api/v1`。请求认证采用安全会话或短期 Access Token + 可撤销刷新机制；关键写操作支持 Idempotency-Key；列表按游标或分页参数返回 nextCursor / total（按需要）。接口字段以实施阶段 OpenAPI 定义为准。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| POST | /auth/register | 注册 |
| POST | /auth/login | 登录 |
| POST | /auth/logout | 登出 |
| GET | /users/me | 当前账户 |
| GET / POST | /agents | 查询市场、创建草稿 |
| GET / PATCH | /agents/:id | 详情、编辑草稿 |
| POST | /agents/:id/publish | 申请审核发布 |
| POST | /agents/:id/disable | 下架 |
| POST | /agents/:id/test | 创建调试 Run |
| GET | /agents/:id/versions | 查询版本 |
| GET | /models | 可用模型 |
| GET | /tools | 授权工具 |
| GET / POST | /jobs | 任务列表、创建任务 |
| GET | /jobs/:id | 任务详情 |
| POST | /jobs/:id/review | 验收及原因 |
| POST | /jobs/:id/retry | 请求重跑 |
| GET | /runs/:id | Run 详情 |
| GET | /runs/:id/events | SSE 事件流 |
| POST | /runs/:id/cancel | 请求取消 |
| GET | /runs/:id/artifacts | 成果列表 |
| GET | /artifacts/:id/download | 授权下载 |
| GET / POST | /workflows | 工作流列表、创建 |
| PATCH | /workflows/:id | 保存草稿 |
| POST | /workflows/:id/validate | 校验结构 |
| POST | /workflows/:id/publish | 发布版本 |
| GET | /credits/account | 积分账户 |
| GET | /credits/ledger | 积分流水 |
| GET | /dashboard/stats | 用户统计 |
| GET / POST | /knowledge-bases | P1 知识库 |
| GET / POST | /disputes | P1 争议处理 |
| GET | /network | P2 协作网络 |

### 9.1 创建任务示例

```http
POST /api/v1/jobs
Idempotency-Key: user-request-001
Content-Type: application/json
```

```json
{
  "title": "生成卡通小猫图片",
  "description": "一只坐在花园里的橘色卡通小猫，暖色调",
  "mode": "agent",
  "agentId": "agent_image_01",
  "agentVersion": 1,
  "budgetCredits": 200,
  "attachments": [],
  "outputRequirements": {"format": "png", "style": "cartoon"}
}
```

返回 HTTP 202（异步受理），并不代表 AI 已执行成功：

```json
{
  "jobId": "job_001",
  "runId": "run_001",
  "status": "QUEUED",
  "heldCredits": 200,
  "eventsUrl": "/api/v1/runs/run_001/events"
}
```

错误响应包含 machine-readable code、message、requestId；区分参数错误、登录失效、禁止访问、额度不足、版本冲突、服务限流及暂时不可用。不得返回密钥或内部堆栈。

### 9.2 运行事件协议示例

```json
{
  "eventId": "run_001-12",
  "sequence": 12,
  "type": "node.completed",
  "runId": "run_001",
  "jobId": "job_001",
  "nodeId": "image",
  "timestamp": "2026-12-18T16:00:00Z",
  "data": {"status": "SUCCEEDED", "artifactIds": ["artifact_01"]}
}
```

事件类型建议：run.queued、run.started、node.started、tool.started、tool.completed、message.delta、artifact.created、usage.updated、node.completed、node.failed、run.retrying、run.succeeded、run.failed、run.cancelled。

SSE 使用事件 ID、心跳和断线补偿；若事件历史超出保留窗口，客户端先获取 Run 最新快照再继续订阅。禁止订阅其他用户的 Run。

### 9.3 工作流 JSON 示例

```json
{
  "schemaVersion": 1,
  "name": "图片生成工作流",
  "nodes": [
    {"id": "start", "type": "start", "position": {"x": 100, "y": 0}, "data": {}},
    {"id": "prompt", "type": "agent", "position": {"x": 100, "y": 120}, "data": {"agentId": "agent_prompt", "version": 1}},
    {"id": "image", "type": "agent", "position": {"x": 100, "y": 240}, "data": {"agentId": "agent_image", "version": 1, "inputMapping": {"prompt": "nodes.prompt.output"}}},
    {"id": "end", "type": "end", "position": {"x": 100, "y": 360}, "data": {}}
  ],
  "edges": [
    {"id": "e1", "source": "start", "target": "prompt"},
    {"id": "e2", "source": "prompt", "target": "image"},
    {"id": "e3", "source": "image", "target": "end"}
  ]
}
```

坐标属于 UI 信息，执行器只消费经过校验的节点逻辑、连接关系、版本和输入输出映射。映射使用受限字段路径，不执行用户提供的任意 JS 表达式。

## 10. 非功能与安全要求

以下性能值仅为 MVP 初始验收目标，需基于测试环境和真实流量验证，不代表当前已实现能力。

| 类别 | 建议要求 |
| --- | --- |
| API 响应 | 不含模型调用时，主要查询/写入接口 P95 ≤ 500ms；异步受理 P95 ≤ 1s（约定测试环境） |
| 实时性 | 已持久化状态事件到在线客户端 P95 ≤ 2s（正常网络） |
| 并发 | 初始支持 50 个同时在线用户、10 个同时执行 Run；按实际模型限额调整 |
| 可恢复性 | Worker 重启后可恢复或明确终止；已确认积分记录不因队列丢失消失 |
| 可扩展性 | API 无状态化；Worker 独立扩容；按模型及租户分别限流 |
| 可观测性 | 使用 requestId/runId/nodeId 串联日志，监控队列等待、失败率、Token、费用 |
| 可访问性 | 支持键盘基本操作、可见焦点、状态文字与颜色双重表达 |
| 数据保护 | TLS、服务端密钥、访问隔离、最小权限、备份、删除策略 |
| 数据保留 | 初始建议常规执行事件 30 天、普通产物 90 天；具体策略、用户删除及审计保留范围待确认 |

安全需求：
- 身份认证及授权：密码安全哈希、登录限流、会话撤销，后台 RBAC、对象级权限校验，必要时 CSRF 防护。
- 外部输入：前后端 Schema 校验，参数化 SQL，安全渲染 Markdown/HTML，文件类型与大小验证，恶意文件处理。
- Prompt Injection：文档、工具返回和外部 Agent 输出均为不可信数据；权限检查在工具网关，不由模型决定。
- SSRF：外部 Endpoint、工具及下载地址实施入口校验、出口网络限制、重定向检查和私网访问阻断。
- 密钥：平台密钥不下发客户端、不写入事件或模型上下文，采用受控凭据存储；按角色授予调用权。
- 副作用：邮件、写入及外部付费操作使用明确授权、幂等与人工审批；执行引擎对结果和费用进行核对。
- 资源安全：限制 Token、工具调用次数、Agent 递归深度、超时、文件大小与总预算；避免无限协作循环。
- 运维：Redis 持久化、容量告警、noeviction 策略与备份；管理员队列 UI 不暴露公网；数据库恢复演练。
- 日志脱敏：禁止记录完整凭据、系统敏感配置、未授权隐私数据；用户数据不默认用于训练。

## 11. 开发阶段与里程碑

建议按下面的顺序优先完成真实业务闭环。工期为初步粗估，不是交付承诺；依赖人员经验、模型接入、设计稿、现有代码和测试投入。

| 阶段 | 主要交付 | 优先级 | 估计人天 |
| --- | --- | --- | ---: |
| M1 基础工程 | React/NestJS/数据库、登录、权限、部署环境 | P0 | 3–5 |
| M2 Agent 平台 | 创建、版本、发布、市场、单 Agent 真实运行和工具 | P0 | 6–9 |
| M3 任务闭环 | Jobs、BullMQ、Worker、SSE、产物、积分冻结结算 | P0 | 7–12 |
| M4 协作 MVP | 预置串行/并行工作流、基础看板、验收、运行图 | P0 | 5–8 |
| M5 测试上线 | 权限、安全、并发、重试、部署及文档 | P0 | 4–7 |
| M6 P1 增强 | React Flow 编辑器、RAG、MCP、质量评估及争议 | P1 | 12–20 |
| M7 P2 扩展 | 外部 Agent、关系图、像素办公室、长期记忆 | P2 | 10–18 |

P0 合计约 25–41 人天；所有阶段约 47–79 人天。仅为单人开发工作量初稿，不包含成熟运营、复杂企业治理或真实支付合规。多人员并行时日历时间需另行安排。

### 前端开发任务

- [ ] 搭建路由、布局、权限、响应式基础组件。
- [ ] Agent 市场、详情、配置及测试页面。
- [ ] Job 创建、列表、运行详情与成果交付。
- [ ] SSE 订阅、重连去重、日志、状态同步。
- [ ] 积分账户、基础 Dashboard、管理端界面。
- [ ] 工作流只读展示，后续扩展 React Flow 编辑器。
- [ ] P2 全局关系图及虚拟办公室。

### 后端与 AI 开发任务

- [ ] 用户认证和权限、数据库迁移、对象存储。
- [ ] Agent CRUD、发布版本、模型与工具适配。
- [ ] Job/Run 状态机、队列、Outbox、Worker 和检查点。
- [ ] Agent Loop、串并行工作流、执行预算与取消。
- [ ] 运行事件、产物、SSE、使用统计、日志脱敏。
- [ ] 积分冻结、结算、补偿、对账及管理员审核。
- [ ] P1 RAG/MCP、条件路由、质量评估。
- [ ] P2 外部 Agent 协议和关系数据聚合。

## 12. MVP 验收测试表

| 编号 | 场景 | 通过标准 |
| --- | --- | --- |
| AT-01 | 新用户完成注册登录 | 能访问工作台；未认证请求被拒绝 |
| AT-02 | 创建、调试、发布 Agent | 使用真实模型取得结果；发布版本固定 |
| AT-03 | Agent 市场及匹配 | 公开 Agent 可搜索；私有 Agent 被隔离 |
| AT-04 | 创建任务 | 额度足够时返回 Job/Run ID 并冻结积分；不足时无任务入队 |
| AT-05 | 重复提交 | 同一幂等请求只创建一个任务和一份冻结 |
| AT-06 | 后台执行 | 关闭浏览器后任务仍能完成，重新进入可查看状态 |
| AT-07 | 模型临时失败 | 按策略有限重试；不可恢复异常直接进入可解释终态 |
| AT-08 | Worker 重启 | 可恢复或终止告警；积分和产物不发生重复结算 |
| AT-09 | 并行工作流 | 独立节点可并发，汇总等待必需依赖，失败分支有明确状态 |
| AT-10 | SSE 断线 | 重连后补齐事件，状态与数据库一致 |
| AT-11 | 取消任务 | 安全停止后续调用、记录已发生用量并释放未消耗预算 |
| AT-12 | 产物交付 | 正确显示并下载授权产物；越权下载失败 |
| AT-13 | 成果验收 | 通过进入完成，拒绝保留原因并支持人工处理 |
| AT-14 | 积分并发/重放 | 不出现超扣、负余额和重复结算 |
| AT-15 | 工具权限 | 恶意 Prompt 无法调用未经授权的工具 |
| AT-16 | 资源越权 | 用户 A 无法读取用户 B 的 Job、Run、附件及事件 |
| AT-17 | 版本追踪 | 修改 Agent 或工作流后历史 Run 仍关联原版本 |
| AT-18 | 环境交付 | 干净环境可按部署文档启动；健康检查、监控及主要自动化测试通过 |

MVP 演示路径：登录 → 创建并调试 Agent → 发布 → 发布图片或文本任务 → Worker 异步执行 → 实时节点状态 → 查看产物 → 验收 → 积分流水 → Dashboard。建议至少演示一次失败重试或取消路径，验证异常处理。

## 13. 待确认事项与风险

| 决策项 | 当前默认建议 | 影响 |
| --- | --- | --- |
| 业务面向个人还是团队/企业？ | 个人 SaaS，数据隔离预留团队扩展 | 账号、RBAC、计费 |
| 主要开发语言？ | TypeScript 全栈 | Agent 运行时部署方式 |
| 首批模型与工具？ | 选择支持工具调用的文本模型及一个图片工具 | 成本、环境与演示能力 |
| Agent 发布规则？ | 管理员审核后公开 | 审核运营成本 |
| 任务接单方式？ | 自动匹配或用户指定，无竞价抢单 | 调度复杂度 |
| 任务验收/重做/退款？ | 手动验收、有限重做、剩余积分释放 | 状态机、费用规则 |
| 是否商业化？ | MVP 非现金虚拟积分；真实支付另期 | 合规与结算 |
| 工作流编辑器优先级？ | 先可执行模板，再可视化编辑 | 前后端工作量 |
| 是否开放第三方 Agent？ | P2，先做内置 Agent | 安全与协议兼容 |
| 原视频的视图还原程度？ | 保留功能理念，自主视觉设计 | UI 与素材投入 |
| 负载、数据留存目标？ | 本稿初始值，压测和评审确认 | 基础设施费用 |
| 预算与开发期限？ | 待确认后重新拆分排期 | MVP 边界 |

主要风险：模型输出不确定性、模型限流及成本波动、长期任务恢复、重复副作用、外部工具安全、工作流复杂度和可视化开发投入。优先通过固定模板、预算约束、版本化数据、幂等、人工审核和小范围真实验证降低风险。

## 14. 交付物清单

- [ ] 产品需求文档及已确认的需求范围。
- [ ] 原创 UI 原型、交互及视觉规范。
- [ ] 前后端与 Worker 源代码、数据库迁移、环境变量模板（不含实际密钥）。
- [ ] OpenAPI 文档、Agent/工具配置 Schema、工作流及事件协议。
- [ ] 测试用例与结果，权限、重试、并发及对账测试。
- [ ] Docker 部署说明、运维手册、监控及备份恢复流程。
- [ ] MVP 演示数据与真实 AI 任务的端到端演示。

---

**核心原则：**先跑通“创建 Agent → 提交任务 → 异步调度 → AI 执行 → 实时展示 → 成果验收 → 积分结算”的真实闭环，再扩展工作流编辑、全局网络、虚拟办公室及第三方 Agent 生态。所有需要评审的业务参数以最终确认结果为准。
