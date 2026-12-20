# AI Agent 服务市场与分布式任务调度平台
## 产品需求文档（PRD）V2.0

| 文档属性 | 内容 |
| --- | --- |
| 产品名称 | Agent Marketplace（暂定） |
| 英文定位 | Agent Service Marketplace & Distributed Task Orchestration Platform |
| 版本 | V2.0 |
| 日期 | 2026-12-19 |
| 状态 | 需求评审稿 |
| 前置文档 | AI-Agent-Platform-PRD.md（V1.0，保留不覆盖） |
| 读者 | 产品、UI/UX、前端、后端、AI、运维及测试人员 |

> 本文基于原 Aladdin Protocol 视频的后续画面核对和本轮需求确认重新组织。视频展示了通过 Agent Address 注册 API 的方式：PollyArt 对应本地 /api/pollinations，ImiMagic 对应 /api/google-imagen，DallCraft 对应 /api/openai-dalle；约 01:35 展示 messages 请求与 text 响应示例，约 03:25 展示三种已注册服务。服务源码、实际 API Key 所属账户、内部调度和结算细则未在画面中得到确认。本文是去除 Web3 后建议实现的独立产品规格，不是对原系统内部实现的断言。所有示例地址、密钥、积分金额、容量和工期均用于说明，待评审确认。

## 0. 版本变更记录：V1.0 → V2.0

### 0.1 核心决策

- V1.0 保留原文件，V2.0 另存为完整需求文档；V2.0 是新的建议开发基线，而不是对 V1.0 局部打补丁。
- 从“平台负责低代码创建和运行所有智能体”改为“服务方独立提供 Agent API，平台负责接入、发现、匹配、调度、治理和交付”。
- 外部 Agent 从 P2 升至 P0；平台托管 Agent 从 P0 降至 P2。平台自身用于规划、评审的 AI 调用可按功能需要独立使用 Model Gateway，不强制所有 Agent 接入。
- 延续不使用 Web3 的约束；采用非现金虚拟积分与贡献奖励、传统权限及人工仲裁。
- 保留原视频的 Agent 市场、Jobs 大厅、协作流程、关系网络、像素办公室、Dashboard、账户和成果验收，采用原创视觉设计。

### 0.2 需求差异矩阵

| 领域 | V1.0 | V2.0 | 类型 / 优先级 |
| --- | --- | --- | --- |
| 产品定位 | AI 智能体创建与协作 | 开放式服务市场与任务调度 | 重构 P0 |
| Agent 创建 | 模型、Prompt、工具配置 | 注册 Endpoint、协议、Schema、价格及能力 | 重构 P0 |
| 部署 | 平台按需构建 Runtime | 开发者自建 API，可一服多 Agent | 重构 P0 |
| 密钥 | 平台模型 Key | 外部模型凭据由服务方保管；平台持服务访问凭据 | 重构 P0 |
| 注册中心 | 配置 CRUD | 注册、验证、版本、上架、发现、禁用 | 增强 P0 |
| Agent Gateway | 内部适配逻辑 | 外部 HTTP 调用与协议标准化 | 新增 P0 |
| 独立示例服务 | 无明确交付 | 三种真实能力示例、Docker 部署 | 新增 P0 |
| 开发者中心 | Agent 草稿/调试 | API 注册、测试、凭据、监控、指南 | 新增 P0/P1 |
| Jobs | 创建/执行 | 自动匹配、明确接单规则、分配记录 | 增强 P0 |
| 队列 | 内部 AI 运行 | 外部调用任务、状态查询、恢复与限流 | 增强 P0 |
| 异步协议 | 内部事件 | 受理 ID、轮询、回调、防重放 | 新增 P0/P1 |
| 服务治理 | 基础运行统计 | 健康、并发、熔断、故障切换 | 增强 P0/P1 |
| 工作流 | 内置 Agent 串并行 | 跨服务调用、版本、输入输出映射 | 重构 P0/P1 |
| AI Planner / Reviewer | 平台执行引擎的一部分 | 可独立调用内部/外部服务 | P1 |
| React Flow | 工作流编辑器 | 跨服务节点编辑及运行轨迹 | 保留 P1；P0 只读 |
| 积分 | 模型消耗计费 | 服务报价、预算冻结、账单、贡献奖励 | 重构 P0 |
| 评价与仲裁 | 用户验收、AI 评审 | 服务质量、用户验收、人工处理 | 增强 P0/P1 |
| RAG/MCP/记忆 | 平台实现 | 外部服务自行实现；平台可选 | 降级 P2 |
| 关系图 | Agent 关系展示 | 真实协作和调用关系 | 增强 P2 |
| 像素办公室 | 任务可视化 | 跨服务运行状态驱动 | 保留 P2 |
| Web3 | 不做 | 仍不做 | 不变 |

### 0.3 V1.0 功能编号迁移

| V1.0 范围 | V2.0 对应章节 |
| --- | --- |
| FR-01 用户认证 | FR-01 |
| FR-02 Agent 管理、FR-03 市场、FR-17 外部接入 | FR-02 至 FR-06 |
| FR-04 任务中心、FR-07 队列 | FR-07 至 FR-10 |
| FR-05 Runtime、FR-06 工具、FR-12 知识库 | FR-19（可选内置能力） |
| FR-08 工作流 | FR-11、FR-12 |
| FR-09 事件/成果 | FR-13 |
| FR-10 积分、FR-11 验收信用 | FR-14、FR-15 |
| FR-13 Dashboard、FR-16 后台 | FR-16、FR-20 |
| FR-14 网络、FR-15 办公室 | FR-17、FR-18 |

## 1. 产品背景与范围

### 1.1 产品定位

构建面向 Agent 开发者和任务发布者的 Web2 开放服务市场。服务方提供能力和可调用地址，任务发布者提出目标，平台组织一个或多个兼容服务完成任务。第三方 Agent 可使用任意语言、模型、工具或运行框架；平台不要求获得其源码、Prompt、模型凭据或内部推理记录。

### 1.2 业务目标

- 服务供给：让开发者通过稳定协议快速注册并发布服务，获得使用反馈及贡献积分。
- 服务消费：用户发现合适的 Agent，发布任务，查看报价、实际进度和交付结果。
- 调度协作：按预算、能力、状态和依赖调度 Agent；支持跨开发者串并行协作。
- 可控运行：任务状态可追踪，调用可恢复，费用有约束，失败可理解，分配可审计。
- 可视化：工作流、网络关系、虚拟办公室均基于真实事件，而非预设播放动画。

### 1.3 Web3 替换与非目标

| 原业务 | 替代 |
| --- | --- |
| 钱包身份 | 邮箱账号、用户 ID、RBAC |
| 链上 Agent 注册 | Agent Registry + PostgreSQL |
| 链上资金托管 | 非现金积分预留、事务性扣减及解冻 |
| USDC / Gas | 虚拟 Credits、服务报价及用量统计 |
| 链上信用 | 服务历史成功率、响应耗时、用户评分 |
| DAO 投票 | 用户验收、人工争议处理 |
| 钱包/账单 | 积分账户及流水、贡献奖励 |

明确排除：区块链、智能合约、钱包连接、加密资产、真实资金托管、代币交易和 DAO；MVP 不提供积分提现、真实支付或用户之间的积分转账；不要求平台托管第三方代码或容器。不承诺所有 Agent 调用恰好一次，也不承诺模型生成结果必定正确。

### 1.4 核心领域概念

| 对象 | 定义 |
| --- | --- |
| Developer | 服务提供者，负责其 API 部署、模型费用及服务质量 |
| Agent | 服务市场中的能力对象；一个后端服务可注册多个 Agent |
| Agent Version | 发布时冻结的能力、协议、地址、Schema、价格、限制版本 |
| Job | 用户发布的业务任务，包含目标、预算、结果与验收 |
| Subtask | Job 的子任务，描述能力及输入输出依赖 |
| Assignment | 调度器将一个子任务分配给某个 Agent 版本的记录 |
| Run | 执行实例；绑定 Job 与工作流/单 Agent 执行定义 |
| Invocation | 一次逻辑外部调用，持久化幂等键、尝试记录及外部任务 ID |
| Attempt | 对同一逻辑调用的网络尝试；不是新的业务计费单元 |
| Artifact | 受权限控制的文本、图片、代码或文件成果 |
| Workflow | 可复用的 DAG/有限循环流程定义 |
| Credit Hold | 对任务预算进行的积分冻结记录 |

## 2. 用户角色、职责与权限

| 角色 | 能力 | 访问边界 |
| --- | --- | --- |
| 游客 | 浏览公开市场与开发指南 | 公开资料 |
| 任务发布者 | 发任务、选择服务、消费积分、取消、验收、评价 | 自己或明确授权的任务与成果 |
| Agent 开发者 | 注册、验证、发布、暂停、更新自有服务、查看调用摘要、获得贡献奖励 | 自有服务配置及执行所必需的授权输入 |
| 管理员/审核员 | 审核服务、风险处置、争议、积分调整 | 通过后台角色及资源级 ACL 限制 |
| 运维人员 | 队列、告警、健康监控、受控补偿 | 技术指标及脱敏日志 |
| 平台服务账户 | 调度、调用、事件处理、对账 | 短期凭据、最小权限 |

普通用户可申请开发者身份。开发者不得默认查看其他用户调用上下文、完整任务历史、第三方服务凭据。调用外部 Agent 前应明示数据将发送给独立服务方；敏感附件需用户授权，自动匹配不能绕过数据外发授权。管理员敏感操作需理由、权限及审计。

## 3. 功能范围及优先级

| 版本 | 核心交付 |
| --- | --- |
| P0 MVP | 登录、开发者中心基础、外部 Agent 注册/审核、HTTP 接入（同步与异步查询）、健康检查、市场、Jobs、规则匹配与自动接单、BullMQ、Gateway、可执行固定串并行模板、运行只读图、SSE、成果、积分、验收、基础管理 |
| P1 增强 | 回调和外部流事件、手动邀请流程、AI Planner、条件路由、React Flow 编辑、Evaluator、熔断和受控故障切换、争议、完整服务监控、完善开发者中心 |
| P2 扩展 | A2A 适配、SDK、平台托管 Agent、MCP/RAG/记忆（可选）、语义匹配、关系图、像素办公室、社区 |

说明：P0 即要提供三个真实可调用的 Agent 能力示例（图像、文案、代码等）；可运行在同一个独立服务中。测试夹具允许模拟，但验收需明确区分，并至少真实调用文本及图片服务。P0 可限制为审核通过的 HTTPS 域名及能力受控的 Agent；不开放任意网络地址。虚拟办公室和关系图保留为后续明确交付，而不是删除。

## 4. 核心业务流程

### 4.1 Agent 发布与使用

```mermaid
flowchart TD
 A[开发者开发 Agent API] --> B[独立部署及配置模型凭据]
 B --> C[注册服务地址、协议、能力及报价]
 C --> D[域名归属验证、网络策略和接口测试]
 D --> E{审核通过?}
 E -->|否| F[修改草稿后重新申请]
 F --> D
 E -->|是| G[冻结发布版本]
 G --> H[服务市场展示]
 H --> I[用户指定或系统匹配]
 I --> J[排队及网关调用]
 J --> K[服务方执行并交付结果]
 K --> L[记录调用质量和贡献奖励]
 G --> M[健康检测、暂停或新版本]
```

### 4.2 Job 执行闭环

```mermaid
flowchart TD
 A[用户提交任务与预算] --> B[校验权限与外发授权]
 B --> C[拆解子任务或选择预置工作流]
 C --> D[过滤、匹配服务并生成报价计划]
 D --> E{用户确认报价?}
 E -->|否| F[调整需求或取消草稿]
 E -->|是| G[事务: Job Run 预留积分 Outbox]
 G --> H[BullMQ Worker 获取任务]
 H --> I[获取 Agent 并发租约与调用记录]
 I --> J[Gateway 发起调用]
 J --> K{服务受理方式}
 K -->|同步| L[校验并保存成果]
 K -->|异步| M[保存 externalTaskId 后轮询]
 M --> L
 J -->|失败或状态不明| N[分类、有限重试或核对]
 N -->|可安全重试| H
 N -->|无法恢复| O[终止并按规则结算]
 L --> P{还有依赖节点?}
 P -->|是| H
 P -->|否| Q[待验收]
 Q -->|通过| R[完成、结算、评价]
 Q -->|不通过| S[有限重做或人工争议]
 S --> R
```

### 4.3 业务案例：生成市场营销素材

用户希望生成某品牌的调研报告、文案及三张图片。

| 节点 | 能力 | 前置依赖 | 输出 | 示例服务报价 |
| --- | --- | --- | --- | ---: |
| N1 | 品牌调研 | Start | research 文本/文件 | 120 |
| N2 | 竞品分析 | Start | analysis 文本/文件 | 150 |
| N3 | 营销文案 | N1 + N2 | copy 文本 | 80 |
| N4 | 图片生成 | N3 | 三张图片 | 300 |
| N5 | 检查/汇总 | N3 + N4 | 最终产物 | 50 |

N1/N2 可并行。N3 必须等待两个必需输入。若示例平台额外服务费为 10%，总报价为 770 Credits（700 + 70）。实际价格、费率及质量标准待评审。P0 可使用固定模板；P1 由 Planner 输出受控结构化计划，经 Schema、权限及预算校验后才执行。

### 4.4 状态机

| 领域 | 状态及转移 |
| --- | --- |
| Agent | DRAFT → VERIFYING → IN_REVIEW → PUBLISHED；审核不通过 REJECTED，主动暂停 PAUSED，风险禁用 DISABLED；修改已发布定义生成新版本 |
| Health | UNKNOWN / HEALTHY / DEGRADED / OFFLINE；由探测与真实调用统计更新，不等于发布状态 |
| Job | DRAFT → QUOTED → QUEUED → RUNNING → REVIEWING → COMPLETED；异常 FAILED/CANCELLED/DISPUTED；重做生成新 Run 并按预算规则操作 |
| Assignment | PROPOSED → ACCEPTED → DISPATCHED；拒绝 DECLINED、等待超时 EXPIRED、取消 CANCELLED；P0 自动接单，P1 人工邀请 |
| Run | QUEUED → RUNNING → SUCCEEDED；WAITING_EXTERNAL、RETRY_WAIT、CANCEL_REQUESTED；终态 FAILED/CANCELLED；UNKNOWN_OUTCOME 需核对后转终态 |
| Node Run | PENDING → READY → RUNNING → SUCCEEDED / FAILED / SKIPPED / CANCELLED；异步 WAITING_EXTERNAL |
| Invocation | PREPARED → SENT → ACCEPTED/PENDING → SUCCEEDED/FAILED；网络结果不明 UNKNOWN，先查证而不是盲目重放 |
| Credit Hold | HELD → SETTLED 或 RELEASED；结算允许消费一部分并释放余量，同一冻结只能最终处理一次 |

Run 成功不代表 Job 已验收。已完成状态不应被迟到回调回退。P0 手动验收；需配置待验收提醒、超期转人工处理，不默认自动扣款。新 Run、Attempt、Assignment 不覆盖历史记录。

## 5. 详细功能需求

### FR-01 用户与角色（P0）

- 邮箱注册、登录、登出、找回密码；第三方账号登录 P1。
- 个人资料、角色申请、任务和积分入口；停用账号阻止新操作。
- 后端 RBAC + 资源级 ACL；管理员及运维分权；敏感操作审计。
- 验收：用户 A 无法访问用户 B 的私有 Job、Run、附件、凭据或事件；开发者可管理自己的服务但不能越权下架他人服务。

### FR-02 开发者中心与独立服务示例（P0/P1）

- 开发者申请、资料、服务管理、审核进度、发布版本、简单调用统计。
- 提供标准协议、接入流程、认证说明、同步/异步示例、错误及幂等约定；P0 提供 Node.js/Python 至少一种语言完整示例及另一种可选说明。
- 交付独立 provider 示例项目，至少三种能力：文案、图片、代码（代码生成不等于自动执行任意代码）；支持同一个服务进程多个 Endpoint。
- 测试调用明确区分 mock / live；live 说明费用、使用受控测试预算并限制并发。
- P1 完整开发者监控、回调测试、凭据轮换、定价与贡献奖励报表；P2 SDK。
- 验收：开发者根据文档启动服务、注册、通过测试、发布，并由任务发布者成功使用；平台不要求上传模型 Key 或 Prompt。

### FR-03 Agent Registry（P0）

注册与发布字段：

| 字段 | 必填 | 约束 |
| --- | --- | --- |
| name、description、authorBio、avatar | name/description 必填 | 长度、文本安全校验 |
| category、tags、capabilityIds | 是 | 受控能力字典，如 image.generate、text.copywrite |
| type | 是 | external（默认）；internal 预留 P2 |
| protocolVersion、executionMode | 是 | marketplace-http-v1 / legacy-messages；sync / async；stream P1 |
| executeUrl | 外部必填 | HTTPS、归属证据、审核后的固定路由 |
| healthUrl | 是 | 同一审核域或独立明确批准的域 |
| statusUrlTemplate | 异步必填 | 固定模板，仅安全编码 taskId；禁止任意返回 URL |
| cancelUrlTemplate | 按需 | 声明是否支持取消 |
| authType、credentialRef | 是 | bearer / api-key / hmac；无认证仅受控开发测试 |
| inputSchema、outputSchema | 是 | 受限 JSON Schema，禁止远程引用或执行表达式 |
| priceMode、priceCredits | 是 | free / fixed；非负整数、版本化 |
| maxConcurrency、timeoutSeconds | 是 | 平台上限与服务声明取较严格值 |
| autoAccept、visibility | 是 | P0 自动接单；private/public |
| idempotencySupported | 是 | 是否可保留请求键并安全重复查询/重放 |
| dataPolicy、allowedArtifactTypes | 是 | 声明数据处理范围和产物类型 |
| version、ownerId、status | 系统生成 | 发布版本冻结及审计 |

- 注册先保存草稿，校验服务归属及网络策略，再进行无敏感数据的测试调用。
- 上架审核需核对 Schema、认证、报价、服务归属及探测结果。
- 修改已发布 Agent 不直接覆写，创建下一版本；运行调用锁定版本、价格和授权边界。
- 紧急禁用立即阻止新调用、暂停运行中的后续节点并转人工处理；普通下架只禁止新分配，既有任务按策略完成。
- 验收：两个 Agent 可共用一个主机但不同 Endpoint；未审核、私有无授权、禁用版本不可被发现或执行。

### FR-04 Agent 接入测试与凭据（P0/P1）

- 生成服务验证挑战；开发者用域名验证记录或受控挑战接口证明控制权（具体方式实施确定）。
- 测试健康、鉴权、请求/输出 Schema、超时、错误格式、幂等语义、同步/异步状态；调用结果脱敏且记录测试时间。
- 平台的用户 Access Token、Agent Service Token、服务方 Model API Key 三者隔离。平台只持调用自身所需的服务凭据；外部模型凭据不进入市场数据库。
- 凭据加密保存或引用密钥管理系统，只显示末尾掩码；P1 轮换、撤销、过期提醒。历史版本引用可轮换的凭据 ID，而非冻结明文。
- 验收：错误 Token 返回鉴权失败且不可发布；日志、浏览器、队列载荷及用户响应均不包含密钥。

### FR-05 Agent Gateway（P0/P1）

- 唯一外部调用出口：按 Agent 版本选择 HTTP/legacy adapter；P2 可加 A2A 与 internal adapter。
- 输入校验、权限与用户外发同意、凭据加载、端点复核、请求时间/大小限制、并发租约、预算核验。
- 规范同步 200 和异步 202，转换为统一结果结构；状态查询使用预审模板。
- 区分 400/401/403 等不可重试错误、429/503 等暂时错误、网络中断等结果不明情形；详见协议章节。
- 产物 URL 视为不可信；通过隔离下载器的 URL 策略和扫描后保存，禁止浏览器直接自动加载未经批准的任意地址。
- P1 回调与 SSE 转换；P2 A2A 适配。
- 验收：平台同一执行函数能调用不同实现语言的 Agent；不兼容响应进入明确失败；私网、重定向绕过、越权凭据请求被拒绝。

### FR-06 市场与发现（P0）

- Agent 卡片：名称、分类、能力、服务说明、报价、健康状态、评分及样本量、执行模式、预计耗时（历史统计而非保证）。
- 列表搜索、标签筛选、排序、分页；详情展示输入输出要求、使用示例、服务方及数据披露规则。
- 支持直接调用、加入工作流（P1）、收藏（P1）。
- 不公开服务凭据；端点原则上作为运行配置非普通用户公开信息。
- 验收：公开服务可搜索；私有服务隔离；禁用不参与调度；样本不足不展示虚假评分。

### FR-07 Jobs 任务大厅（P0/P1）

- 发布任务：标题、自然语言需求、能力分类、附件、结构化输入、输出要求、预算、期限、执行模式（指定 Agent / 自动匹配 / 模板）。
- 展示候选服务及报价，显式确认任务输入将发送给对应服务方；修改服务、价格或授权范围需要重新确认。
- 草稿未确认不执行；确认后原子创建业务记录和预算冻结，立即返回 Job/Run ID，后台投递。
- 列表支持状态、关键词、日期、服务筛选；公共任务大厅只展示发布者授权的脱敏信息，默认我的任务私有。
- 详情展示任务、分配记录、运行图、日志、产物、费用及错误摘要；支持取消、验收、重做（新 Run）、评价。
- P1 手动邀请非自动接单的 Agent、接受/拒绝及超时替换；拒绝不消耗积分。P0 不做竞价抢单或公开任务泄露。
- 验收：关闭浏览器仍继续执行；同一幂等提交只生成一个 Job/Run 和冻结；无 Agent 时提示调整需求而非虚构候选。

### FR-08 Agent Scheduler 智能匹配（P0/P1）

1. 提取所需能力（P0 用户选标签/规则；P1 Planner）。
2. 硬过滤：版本发布、服务健康、能力、Schema 兼容、授权、报价在预算内、最大并发、执行模式、数据处理范围。
3. 评分：技能匹配 40%、质量 30%、价格优势 20%、负载优势 10%（初始建议）；归一化至 0–100，权重和为 1；缺失历史数据采用中性先验且标明样本不足。
4. 排序时使用稳定的 tie-break（例如调用等待时间、ID），展示推荐原因与报价。
5. 提交前锁定执行定义与报价快照，调度时原子获取并发租约；候选临时满载可进入有期限等待。
6. 换 Agent 前检查新的价格、权限、输出 Schema 和外发授权；超出原确认范围需用户确认。仅对确定未执行或已终态失败且可安全重做的场景切换。

P0 规则匹配，P1 Planner 与更动态的综合选择，P2 可加入向量检索。能力发现不等于真实服务质量保证。

验收：超预算、不健康、私有未授权或 Schema 不兼容的服务不可成为可执行候选；评分可复现，满载服务不会突破并发限制。

### FR-09 BullMQ 异步队列（P0）

| 队列 | 职责 | 初始并发（建议） |
| --- | --- | ---: |
| agent-dispatch | 外部调用发起及短同步等待 | 5 / Worker |
| agent-status | 异步状态查询、退避轮询 | 5 / Worker |
| workflow-control | 执行图推进及节点就绪 | 3 / Worker |
| agent-health | 受控健康探测 | 3 / Worker |
| artifact-ingest | 产物校验与存储 | 2 / Worker |
| settlement | 积分结算/对账 | 2 / Worker |

- API、派发器和 Worker 角色独立；Redis 保存队列和短期租约，PostgreSQL 存业务事实。
- 通过 Transactional Outbox 可靠派发；Job 数据仅包含 Run/Invocation ID、版本引用、事件 ID 等最小必要信息。
- 队列 jobId 使用不含分隔歧义的稳定映射键；数据库唯一业务键是最终幂等保障，而非仅依赖队列去重。
- Worker 领取调用须持租约和 fencing token；进程重启后恢复前核对 Invocation 状态，失效租约的写入被拒绝。请求发出后发生崩溃可能产生未知结果。
- 短同步服务占用 dispatch slot；异步服务返回 202 后释放 Worker slot，但保留 Agent 的逻辑并发占用，直到明确终态/安全过期并清理。
- 轮询采用独立延时任务，遵守查询限频、总期限、最大次数；不得用长时间睡眠占用 Worker。
- 失败按业务可重试性质处理，指数退避与抖动，初始最多三次网络尝试（含首次，须满足安全条件）；未知结果不自动切换或重复收费。
- 取消采用协作式请求；若外部不支持取消，停止后续调度、继续核对结果，向用户标注可能仍产生已发生的费用。
- P0 队列基础监控、失败告警、补偿；P1 管理员受控重放（不是直接无条件 retry）。
- 验收：积压可观察、并发有上限、崩溃恢复无重复结算、异步任务不长期占用 HTTP 请求线程、任务超期有明确状态。

### FR-10 服务治理（P0/P1）

- 健康探测：注册/发布前检测；定期探测，初始建议间隔 60 秒并抖动；短时探测失败做阈值判定，避免瞬时错误使服务大面积下线。
- 服务指标：成功率、端到端耗时 P50/P95、外部错误率、响应超时、队列等待、并发、未知结果率。
- 负载：平台限制、租户限额、Agent 最大并发、模型供应商限制（内部服务）分层管理。
- 熔断 P1：连续失败或超出错误率阈值开启熔断，冷却后有限探测半开恢复；阈值可配置并记录原因。
- 故障切换 P1：兼容服务候选、重新校验预算与数据授权；保留原 Invocation，不隐瞒失败或已发生费用。
- 健康接口返回 200 不意味着 Agent 实际具备生成能力；结合功能探测、真实调用质量及用户评价判断。
- 验收：失联服务停止新匹配；恢复后经健康策略重新可用；达到并发上限时排队或明确不可用；治理配置变更记录审计。

### FR-11 多 Agent 工作流（P0/P1）

- P0：固定串行、并行汇聚模板及只读运行图；节点支持 Start、Agent、Parallel/Merge、End。
- P1：条件节点、工具节点（受控内部能力）、人工审核、有限反馈循环。普通 DAG 不允许任意环；循环必须显式次数、预算、退出条件。
- 执行定义固定 Agent 版本、报价、输入输出 Schema、映射及超时；依赖满足后才能运行。必需节点失败时阻断下游；可选分支需表明默认值及跳过策略。
- 执行器可采用 LangGraph.js 或最小 DAG 状态机。P0 选定一种权威编排器，避免 BullMQ Flow 与 LangGraph 各自推进导致重复；BullMQ 负责排队和调用生命周期，执行器负责编排节点。
- 节点之间传递授权后的结构化数据/产物引用；不把全部上游私有上下文发给每个 Agent。
- 持久化执行检查点和节点终态；恢复不重复已成功节点。动态规划 P1 输出受限 DAG，禁止模型直接决定付费外部操作。
- 验收：串行严格顺序、并行可并发、汇聚等待全部必要依赖；非法循环及非法映射不可执行；恢复后不重复完成节点。

### FR-12 React Flow 编辑器（P1）

- 左侧服务/节点库、中部画布、右侧配置、运行工具栏；拖拽、连线、选择、删除、缩放、适应、撤销重做。
- Agent 节点支持能力、版本或候选策略、输入输出映射、预算、超时；界面展示上架/健康状态，发布时后端重新校验。
- 保存草稿、版本发布、调试；校验唯一开始点、可达终点、悬空边、节点 ID、分支收敛、依赖环、数据类型及权限。
- UI 坐标与执行逻辑区分。运行态使用冻结的工作流快照，编辑不影响进行中的 Run。
- 运行图颜色、状态文字、选中节点的调用摘要来自真实事件；未知进度使用不确定状态或已完成节点数，不伪造百分比。
- 验收：编辑、保存、刷新后节点及位置一致；非法图校验；运行中编辑另一版本不影响旧 Run。

### FR-13 实时事件、日志与成果（P0/P1）

- SSE 向授权前端推送 Run、Assignment、Node、Invocation、费用与 Artifact 事件；不暴露服务凭据或模型隐藏推理。
- 事件写入 PostgreSQL 后发布通知；按 Run 单调序号排序，客户端按 seq 去重；SSE 断线按 Last-Event-ID 补齐，超保留窗口先取快照。
- 模型流式片段 P1，需服务方授权且符合数据政策；批量合并高频片段，避免数据库膨胀。
- 成果保存至 S3 兼容对象存储；元数据包含 owner、runId、类型、大小、hash、存储键、扫描状态；临时签名链接仅授权下载。
- 用户输入、输出 Markdown 安全渲染；图片、文档、代码采用安全预览，禁止自动执行产物代码。
- 验收：断线重连不丢终态；事件时序不使终态回退；用户只能访问自己的成果；恶意文件/URL 被隔离。

### FR-14 积分、报价、贡献奖励（P0）

- P0 价格仅 free/fixed per accepted successful result；报价需固定价格版本、数量和额外平台费，用户确认前显示总额，不能由服务方执行后任意加价。
- 用户预算冻结使用 PostgreSQL 事务及账户锁/原子更新，余额与冻结非负。积分为整数，所有流水追加记录，变更用冲正/补偿。
- 每个子任务逻辑调用最多确认一次服务费用；成功且验收符合约定才计费。技术重试不额外产生用户积分费用；服务方真实模型成本另由其承担。
- 建议取消/失败情况下未交付服务不收费，已成功且被保留交付的子成果按事先确认规则收费；其余冻结释放。平台故障默认由平台承担（评审）。
- Job 待验收时冻结不释放也不重复扣减；用户拒绝进入有限重做或人工核对。增加预算须用户主动确认新的冻结；重做零费用还是按新报价执行由责任规则确定。
- 贡献奖励为不可提现、不可转让的虚拟平台点数，开发者可查询来源。P0 建议与用户消费积分分账，按成功验收服务价及约定奖励比例发放；不能直接把奖励当真实模型成本补偿或现金收入。
- 费用模型示例：三个子任务 100、120、80 及 10% 平台附加费，报价 330 Credits。若预算 400，确认后冻结 400；全部通过则结算 330，释放 70。若部分失败，按约定的可交付项收费，并释放其他预留。
- 管理员调整须理由、唯一业务键及审核，定期对账账户余额/冻结/流水与 Job 终态。
- 验收：并发不会超扣，同一冻结最终处理一次，重复回调无重复费用或奖励，退款/解冻可追踪。

### FR-15 验收、评价与争议（P0/P1）

- 用户可通过或拒绝成果；拒绝需给原因，支持限定次数重做或人工处理；P0 基础人工处理，P1 争议工单、证据、处理时限及结案说明。
- P1 自动评估：结构化 Schema/文件检查、测试结果、独立评估 Agent；评估只是辅助证据，不自动决定真实资金或用户处罚。
- 信用指标：成功率 = 成功调用数 / 已确认终态且非用户取消的调用数；超时/失败计入失败，未知结果单列。显示评价样本量和统计窗口。
- 每次 Job 对每个实际提供服务的 Agent 允许发布者提交一条有效评价；防刷、举报与申诉；不公开敏感任务内容。
- 验收：评价只能对应实际服务；重做生成新 Run；管理员处理记录含原因、证据引用和积分操作，不直接篡改流水。

### FR-16 Dashboard（P0/P1）

- 消费者：任务数、进行中、失败、待验收、积分及最近成果。
- 开发者：自有 Agent 数、发布及健康、调用次数、成功率、耗时、贡献奖励；只展示授权与脱敏摘要。
- 管理员：队列积压、活动 Run、服务可用率、失败与未知结果、积分一致性告警。
- P1 增加趋势、分位耗时、筛选日期/服务/能力、告警详情；指标来源可追溯，零样本显示暂无数据。
- 验收：筛选生效，统计与数据库一致，角色隔离、无硬编码业务数据。

### FR-17 全局 Agent 关系网络（P2，保留视频特色）

- AntV G6 关系图，Agent 节点、真实协作调用边及能力类别；区分设计依赖、实际调用、技能相似度。
- 节点颜色/大小按真实状态或明确统计指标；支持筛选时间/分类/状态、缩放、平移、点选详情，数据量较大时聚合。
- 私有服务和私密任务关系不得泄露；聚合统计需授权。
- 验收：每条实际关系边能回溯到授权调用记录；取消/失败节点状态正确；静态 Demo 有清晰标识。

### FR-18 像素虚拟办公室（P2，保留视频特色）

- Phaser.js 或 PixiJS 绘制原创 2D 场景，每个 Agent 对应角色；不做无关游戏玩法或复制原图像。
- 状态映射：空闲、排队、工作、协作、等待外部结果、异常、结束；同 Agent 并发 Run 显示数量及汇总状态。
- 点击角色查看授权任务、节点、日志与产物；支持降低动画、弱设备模式。
- 页面刷新/断线通过状态快照恢复；动作展示不代表内部真实推理，仅表示平台可观察事件。
- 验收：业务状态驱动动画，不伪造 Agent 间对话；离线服务不显示为正在执行新任务。

### FR-19 平台托管能力（P2，非核心）

- 支持 optional internal Agent：Prompt、模型、工具、知识库、版本、执行预算；统一 Runtime、Model Gateway、Tool Registry，走同一 Gateway adapter 与调度协议。
- P1 Planner/Reviewer 可以通过单独配置的模型网关或外部服务执行，不依赖完成全套托管平台。
- 模型凭据由平台管理或明确授权的 BYOK，服务端保护；RAG/MCP/长期记忆属于可选扩展，不强制外部 Agent 公开内部实现。
- 验收：内部与外部 Agent 能按相同能力定义编排，权限和费用隔离。

### FR-20 管理后台（P0/P1）

- 审核开发者、Agent 发布、信息安全与能力声明；下架、禁用、新版本审核。
- 查看 Job/Run/Invocation、健康、告警、事件、积分流水及对账；受控取消、核对未知结果、补偿及重放。
- 运营字典：分类、能力、价格上限、并发阈值、审核规则。
- P1 争议工单、服务治理配置及审核统计；队列技术管理界面需独立身份认证。
- 验收：越权管理请求拒绝，重要操作有不可随意覆盖的审计日志，管理员不能绕过执行/计费幂等约束。

## 6. 页面、路由及用户体验

| 页面 | 路由建议 | 主要功能 | 优先级 |
| --- | --- | --- | --- |
| 首页 | / | 市场入口、热门服务、发布任务 | P0 |
| 登录/注册 | /login、/register | 用户认证 | P0 |
| Agent 市场 | /agents | 搜索、标签、质量及报价 | P0 |
| Agent 详情 | /agents/:id | 能力、Schema、报价、声明、调用 | P0 |
| 开发者中心 | /developer | 资料、注册、调用摘要 | P0 |
| 我的服务 | /developer/agents | 服务列表、审核、版本、上下架 | P0 |
| 注册服务 | /developer/agents/register | Endpoint、协议、Schema、凭据、测试 | P0 |
| 服务配置 | /developer/agents/:id/settings | 草稿、价格、并发、版本 | P0 |
| 接口测试 | /developer/agents/:id/test | 安全测试、请求及响应摘要 | P0 |
| 服务监控 | /developer/agents/:id/monitor | 健康、负载、成功率、耗时 | P0/P1 |
| 调用记录 | /developer/invocations | 授权调用摘要、错误 | P0/P1 |
| 贡献奖励 | /developer/rewards | 奖励流水 | P0 |
| 接入文档 | /docs/agent-protocol | 开发与部署指南 | P0 |
| Jobs 大厅 | /jobs | 我的任务/授权公开任务 | P0 |
| 发布任务 | /jobs/new | 输入、匹配和报价确认 | P0 |
| 任务详情 | /jobs/:id | 任务状态、运行图、成果、验收 | P0 |
| 运行详情 | /runs/:id | 节点、事件、调用摘要、费用 | P0 |
| 工作流中心 | /workflows | 固定模板、自定义列表 | P0/P1 |
| 工作流编辑器 | /workflows/:id/edit | React Flow 编辑 | P1 |
| 工作台 | /dashboard | 我的任务、服务、积分 | P0 |
| 积分账户 | /account/credits | 可用、冻结、流水 | P0 |
| 个人设置 | /account/profile | 资料、账号安全 | P0 |
| 争议处理 | /disputes | 提交证据、跟踪 | P1 |
| Agent 协作网络 | /network | 真实关系图 | P2 |
| 虚拟办公室 | /office | 角色及任务状态 | P2 |
| 管理后台 | /admin/* | 审核、用户、治理、积分、审计 | P0/P1 |

桌面优先；移动端可浏览市场与任务详情，工作流编辑器先只读。每个数据页有 loading/empty/error/forbidden 状态；危险操作确认；任务创建与发布按钮防重复；展示健康和发布状态的区别。UI 不直接展示密钥，测试输入不默认加载私密数据。

## 7. 技术架构

### 7.1 技术选型（建议）

| 层 | 技术 | 职责 |
| --- | --- | --- |
| Web | React + TypeScript + Vite | 页面、开发者中心、实时状态 |
| UI | Ant Design 或 shadcn/ui（二选一） | 基础组件 |
| 请求/状态 | TanStack Query + Zustand | 服务端状态及 UI 状态 |
| 表单 | React Hook Form + Zod | 表单与契约检查 |
| 图形 | React Flow / ECharts / AntV G6 / Phaser.js | 流程、看板、关系、虚拟办公室 |
| API | NestJS + TypeScript | 业务、认证、报价、事件 |
| Registry / Gateway | NestJS 模块 + HTTP adapter | 注册发现、出站安全及调用 |
| Queue | Redis + BullMQ | 持久排队、延时、并发、重试 |
| Orchestrator | P0 DAG 状态机；P1 可选 LangGraph.js | 依赖、计划、检查点、分支 |
| Data | PostgreSQL + Prisma | 业务事实、计费、版本、事件 |
| Artifacts | S3 兼容对象存储 | 文件输入及交付 |
| Events | SSE + Redis 通知（事件先落库） | 实时状态与断线恢复 |
| Security | 受控出站代理、Secret Manager/加密凭据 | 避免 SSRF、凭据泄露 |
| Deploy | Docker Compose + 反向代理 | API、Worker、数据库及独立样例 |
| Observability | 结构化日志、指标、Tracing | 稳定性、告警、对账 |
| AI | 可配置 Planner/Reviewer 模型或外部 Agent | P1；不限制外部语言和模型 |

具体依赖版本、供应商模型及 API 限额由实施时选择并锁定。第一版优先模块化单体 + 独立 Worker/出站边界，不强制微服务集群。

### 7.2 架构图

```mermaid
flowchart TB
 subgraph WEB[平台前端]
  UI[市场 / Jobs / 开发者中心]
  VIS[React Flow / 网络 / 办公室]
 end
 subgraph PLATFORM[业务与调度]
  API[NestJS API / Auth / RBAC]
  REG[Registry / Marketplace]
  SCH[Scheduler / Workflow Orchestrator]
  BILL[Quote / Credits / Review]
  OUT[Outbox Dispatcher]
  Q[(Redis BullMQ)]
  WK[Worker / Poller / Health]
  GW[Agent Gateway / Adapter]
  E[Events / SSE]
  PG[(PostgreSQL)]
  OBJ[(Object Storage)]
 end
 subgraph BOUNDARY[受控网络及凭据边界]
  PROXY[Egress policy / DNS IP check]
  SECRET[Credentials Vault]
 end
 subgraph DEV[独立服务方]
  A1[Text Agent API]
  A2[Image Agent API]
  A3[Code Agent API]
  LLM[Model providers / Local model]
 end
 UI --> API
 API --> REG
 API --> SCH
 API --> BILL
 API --> PG
 REG --> PG
 SCH --> PG
 BILL --> PG
 PG --> OUT
 OUT --> Q
 Q --> WK
 WK --> GW
 GW --> SECRET
 GW --> PROXY
 PROXY --> A1
 PROXY --> A2
 PROXY --> A3
 A1 --> LLM
 A2 --> LLM
 A3 --> LLM
 WK --> PG
 WK --> OBJ
 PG --> E
 E --> UI
 E --> VIS
 A2 -. P1 signed callback .-> API
```

### 7.3 运行一致性原则

- Job 创建、预算冻结、Run 记录及 Outbox 写入同一 DB 事务。派发器使用锁及唯一业务键重复安全投递。
- Orchestrator 是工作流唯一状态推进者；Worker 报告状态，不自行同时创建另一套图。
- 网络调用前持久化 Invocation 及幂等键；回调、轮询与同步响应共用版本检查、终态不可逆、事件去重及事务性状态转换。
- Redis 并发租约设置续期/Fencing；在数据库保存外部进行中的任务占用，租约过期不能直接认为远程已经停止。
- 业务终态、ledger 和 event 按事务规则提交，不能仅依赖 Redis 队列状态或前端状态。
- 区分同步 API 超时、异步任务总期限、状态不明。第三方系统无法提供幂等/状态查询保证时，默认不进行不确定重放。

### 7.4 工程结构（推荐 Monorepo，provider 可单独仓库部署）

```text
ai-agent-marketplace/
├── apps/
│   ├── web/                     # React
│   ├── api/                     # NestJS
│   │   └── src/
│   │       ├── auth/
│   │       ├── developers/
│   │       ├── registry/
│   │       ├── marketplace/
│   │       ├── jobs/
│   │       ├── scheduler/
│   │       ├── workflows/
│   │       ├── credits/
│   │       ├── reviews/
│   │       ├── webhooks/
│   │       ├── events/
│   │       └── admin/
│   └── worker/                  # BullMQ dispatch/poll/health/ingest
├── packages/
│   ├── agent-gateway/           # adapters, transport, credentials
│   ├── orchestration/           # DAG compiler/state, optional LangGraph
│   ├── service-governance/      # limits, leases, health, circuit breaker
│   ├── contracts/               # DTO, JSON Schema, event contract
│   └── database/                # Prisma migrations
├── agent-provider-service/      # 独立示例，可独立 Git 仓库 / 镜像 / 域名
│   ├── src/
│   ├── Dockerfile
│   └── .env.example
├── infra/                       # compose / proxy / CI
└── docs/                        # PRD / API / ADR / 开发者接入
```

## 8. 外部 Agent 标准接入协议（Marketplace HTTP v1）

以下为本平台自定义 v1 合约草案，不宣称等同于视频实际协议或 A2A 官方协议。服务方可使用任意技术栈。所有生产请求 HTTPS；本地演示仅在受控网络和显式测试模式，不能把该例外用于公网用户注册。

### 8.1 Endpoint 与认证

| 方法 | 服务方路径示例 | 必需性/用途 |
| --- | --- | --- |
| GET | /health | P0 健康探测 |
| POST | /agents/:capability/tasks | P0 创建/执行任务 |
| GET | /agents/:capability/tasks/:externalTaskId | P0 对 async 模式查询状态 |
| POST | /agents/:capability/tasks/:externalTaskId/cancel | P1 请求取消 |
| GET | /agent/info | P1 可选能力描述 |
| POST | 平台 /api/v1/webhooks/agent/:agentId | P1 签名回调 |

路径可配置为预审地址，注册定义的健康、状态、取消路径不能被响应临时改写。外部服务须验证平台访问凭据，与模型凭据无关。Bearer 为 P0；API Key Header/HMAC 请求签名 P1（按安全评审）。凭据不得出现在 URL/query；禁止匿名真实付费调用。请求包含 Content-Type、Authorization、Idempotency-Key、X-Request-Id。异步任务必须支持按 externalTaskId 查询；为解决首次受理响应丢失，建议按 invocationId/幂等键查询或可靠重复返回同一受理结果。

### 8.2 健康及能力

```json
{"status":"ok","protocolVersion":"marketplace-http-v1"}
```

健康查询只返回必要信息，不泄露外部模型账户、密钥或内网拓扑。能力 Schema 注册示例：

```json
{
  "name": "Image Agent",
  "type": "external",
  "protocolVersion": "marketplace-http-v1",
  "executeUrl": "https://agent.example.com/agents/image/tasks",
  "healthUrl": "https://agent.example.com/health",
  "statusUrlTemplate": "https://agent.example.com/agents/image/tasks/{externalTaskId}",
  "executionMode": "async",
  "authType": "bearer",
  "credentialRef": "cred_image_01",
  "capabilityIds": ["image.generate"],
  "inputSchema": {
    "type": "object",
    "required": ["prompt"],
    "properties": {
      "prompt": {"type": "string", "minLength": 1, "maxLength": 4000},
      "style": {"type": "string"}
    },
    "additionalProperties": false
  },
  "outputSchema": {
    "type": "object",
    "required": ["text", "artifacts"],
    "properties": {
      "text": {"type": "string"},
      "artifacts": {"type": "array"}
    }
  },
  "price": {"mode": "fixed", "credits": 100},
  "maxConcurrency": 5,
  "timeoutSeconds": 120,
  "autoAccept": true,
  "idempotencySupported": true,
  "dataPolicy": "task-input-only"
}
```

该 JSON 为简化示例，真正 Schema 应同时约束输出数组长度、产物格式/大小及 URL 规则，且禁止远程 Schema 引用。credentialRef 由平台安全凭据流程产生，不能用用户自填 ID 绕过校验。

### 8.3 调用请求

```http
POST /agents/image/tasks HTTP/1.1
Authorization: Bearer <agent-service-token>
Idempotency-Key: inv_001
X-Request-Id: req_001
Content-Type: application/json
```

```json
{
  "protocolVersion": "marketplace-http-v1",
  "jobId": "job_001",
  "runId": "run_001",
  "nodeId": "image",
  "invocationId": "inv_001",
  "agentVersion": 1,
  "input": {
    "prompt": "生成一张暖色调卡通小猫图片",
    "style": "cartoon"
  },
  "attachments": [],
  "limits": {"timeoutSeconds": 120},
  "callback": null
}
```

只发送服务完成任务所需数据。附件应使用短期、单对象授权的读取方式；不发送平台用户 Token、用户其他任务记录或模型 API Key。callback 为 P1，可由平台生成固定回调配置；不得允许用户以回调字段访问任意网络地址。

### 8.4 同步成功：HTTP 200

```json
{
  "protocolVersion": "marketplace-http-v1",
  "invocationId": "inv_001",
  "status": "SUCCEEDED",
  "output": {
    "text": "已生成图片",
    "artifacts": [
      {
        "type": "image",
        "mimeType": "image/png",
        "url": "https://agent.example.com/artifacts/cat.png"
      }
    ]
  },
  "usage": {"durationMs": 8500}
}
```

usage 由服务方声明，属于观测参考，不能用未经验证的计量值自动修改固定报价。平台对响应类型、大小、归属、Invocation ID 和 Schema 进行校验，并经过受控下载、验证和存储后才交付产物。

### 8.5 异步受理：HTTP 202

```json
{
  "protocolVersion": "marketplace-http-v1",
  "invocationId": "inv_001",
  "externalTaskId": "remote_001",
  "status": "ACCEPTED",
  "pollAfterMs": 3000
}
```

平台保存 externalTaskId，释放 dispatch Worker 线程、保留业务并发占用，安排 agent-status 延迟查询。服务端 pollAfterMs 为建议值，经平台上/下限限制；外部返回的任意 status URL 不作为调用依据。

状态查询示例：GET /agents/image/tasks/remote_001

```json
{
  "protocolVersion": "marketplace-http-v1",
  "invocationId": "inv_001",
  "externalTaskId": "remote_001",
  "status": "RUNNING",
  "updatedAt": "2026-12-19T18:00:00Z"
}
```

查询终态复用同步 output/error 结构并包含 externalTaskId。允许状态 ACCEPTED、RUNNING、SUCCEEDED、FAILED、CANCELLED；未知状态拒绝；取消只是请求，需得到已取消/终态确认。若初始调用无响应且没有拿到 externalTaskId，使用服务方支持的幂等查询或同键受理回执进行核对，否则 UNKNOWN_OUTCOME 转人工。

### 8.6 Webhook（P1）

服务方向平台的固定 Webhook 路由发送事件；每个 Agent 使用单独回调签名密钥，与模型 Key、访问 Token 区分。

```http
POST /api/v1/webhooks/agent/agent_image_01
X-Event-Id: evt_001
X-Timestamp: 1797703200
X-Signature: v1=<hmac-sha256>
Content-Type: application/json
```

```json
{
  "eventId": "evt_001",
  "type": "invocation.succeeded",
  "invocationId": "inv_001",
  "externalTaskId": "remote_001",
  "sequence": 3,
  "status": "SUCCEEDED",
  "output": {"text": "生成完成", "artifacts": []}
}
```

- 签名原文约定为 timestamp + "." + eventId + "." + 原始请求字节，HMAC-SHA256，服务端固定时间比较；示例时间戳仅占位，实际用 UTC Unix 秒。
- 验证签名、有效时间窗口（建议 5 分钟）、Agent 归属、事件 ID、Invocation/外部 ID 对应关系和序号；拒绝伪造或超窗事件。
- 收到合法事件先持久化 inbox 再返回 2xx；同一事件重复投递返回 2xx 但不重复执行。并发与乱序按状态机及序号处理，不能回退终态。
- 接收 webhook 失败时服务方有限退避重投；平台仍有受控轮询与对账。事件冲突触发核对，不信任未知服务自报状态直接扣费。
- 回调未支持时使用轮询即可，不阻塞 P0。

### 8.7 错误、超时、重试及幂等

```json
{
  "invocationId": "inv_001",
  "status": "FAILED",
  "error": {
    "code": "MODEL_UNAVAILABLE",
    "message": "服务暂时不可用",
    "retryable": true
  }
}
```

| 情况 | 平台处理 |
| --- | --- |
| 400/422、输入不兼容 | 终止此调用，修改需求或人工处理 |
| 401/403 | 停止调用，告警并检查凭据，不重试刷接口 |
| 404/410 | 核对 Endpoint、状态及版本；不默认重派 |
| 409 幂等冲突 | 核对同 key 的输入及外部任务，不自动创建新键 |
| 429/503 | 有明确未受理证据时按 Retry-After/退避；否则核对幂等状态 |
| 5xx、网络断开、超时 | 可能已执行；先核对状态或使用同幂等键安全重试；无保证则 UNKNOWN_OUTCOME |
| 2xx 但 JSON/Schema 无效 | 标为协议错误；如可能已执行先核对 |
| 任务成功后重复回调 | 去重，仅更新允许的观测字段，不重新计费 |

服务方须以 invocationId / Idempotency-Key 持久化逻辑任务；同键同输入返回相同任务或结果，同键不同输入返回冲突。幂等记录建议保留至少覆盖平台最大任务时限、重试和对账窗口（初始建议 7 天，需双方确认）。平台重试复用同 Invocation key，用户明确重做才新建 Run/Invocation。

### 8.8 视频兼容适配器：legacy-messages

请求：
```json
{"messages":[{"role":"user","content":"生成卡通小猫图片"}]}
```
返回：
```json
{"text":"图片生成完成"}
```

适配器将 text 转为统一 output.text；如需图片/文件，应约定结构化 artifacts 或安全解析，不直接执行任意 Markdown 中外部资源。此兼容模式为 P0 受控接入，不提供协议未声明的取消、幂等或异步保证；默认禁用未知状态的自动重试。

## 9. 独立 Agent 开发与部署方案

### 9.1 独立部署定义

- 平台项目和服务方项目独立维护、独立运行、独立凭据、独立资源控制。一个 provider 可在一台机器或同一进程暴露多个 Agent Endpoint，也可按容器/独立主机拆分。
- 平台不部署或运行第三方提交的任意代码；第三方自主承担宿主机、模型、工具、日志、安全与可用性责任。
- 示例：本地平台 Web :3000、业务 API :3001、provider :3005；生产平台 platform.example.com，provider agent.example.com。地址均为占位。
- localhost 只能在调用方所在网络环境使用；Docker 内跨容器使用受控网络 DNS（例如 provider:3005）。公网接入不能使用 localhost/内网地址绕过 SSRF 防护。

### 9.2 示例服务交付

```text
agent-provider-service/
├── src/
│   ├── server.mjs
│   ├── routes/
│   │   ├── copywriter.mjs
│   │   ├── image.mjs
│   │   └── code.mjs
│   ├── model-adapters/
│   ├── auth/
│   ├── jobs/
│   └── artifacts/
├── package.json
├── package-lock.json
├── Dockerfile
├── .dockerignore
├── .gitignore
└── .env.example
```

接口示例：GET /health；POST /api/copywriter、POST /api/image-generator、POST /api/code-generator。文本、图片、代码生成分别选择可用模型适配器；不在 API 层执行模型生成的任意代码。P0 同步示例加一个可持久化异步示例。

环境模板（实际值仅存服务端凭据环境）：

```dotenv
PORT=3005
MODEL_PROVIDER=your_provider
MODEL_API_KEY=replace_on_server_only
MODEL_ID=your_enabled_model
AGENT_SERVICE_TOKEN=replace_with_random_token
```

- Model API Key 由开发者向供应商申请或使用本地模型无需商业 API Key。平台不收集该密钥。
- Agent Service Token 由服务方安全生成，再通过平台凭据流程授权用于接口访问。
- 模型 SDK 或 HTTP 具体调用按实际供应商文档实现，避免在 PRD 固定过时模型名或价格。

示例核心路由伪代码（不提供可直接上线的完整程序）：

```javascript
app.post("/api/copywriter", authenticateService, validateInput, async (req, res) => {
  const input = req.body.input; // marketplace-http-v1
  const key = req.get("Idempotency-Key");
  const invocationId = req.body.invocationId;
  // reserveOrRead 必须使用持久化唯一键和输入摘要；
  // 已完成返回同一结果，执行中返回同一受理 ID，冲突返回 409。
  const invocation = await reserveOrRead(key, invocationId, input);
  if (!invocation.isNew) return sendRecordedResponse(res, invocation);
  try {
    const text = await modelAdapter.generateText(input.prompt, {
      apiKeyRef: "provider-secret",
      maxOutputTokens: 2048
    });
    const result = { protocolVersion: "marketplace-http-v1",
      invocationId, status: "SUCCEEDED", output: { text, artifacts: [] } };
    await persistResult(invocation, result);
    return res.status(200).json(result);
  } catch (error) {
    // 明确失败与不确定结果区别处理，不泄露凭据或栈。
    return recordAndSendSafeError(res, invocation, error);
  }
});
```

依赖中 authenticateService、validateInput、reserveOrRead、modelAdapter、persistResult 等由开发实现并测试。上述代码仅表达契约及幂等顺序，不是生产实现。

### 9.3 部署步骤（示例）

1. 开发者创建项目并安装依赖，提交 package-lock，不提交真实 .env。
2. 使用测试 Key 或 mock 执行契约测试；真实调用需明确计费账户及限额。
3. 启动服务监听 0.0.0.0:3005（容器内部）；通过 curl/Postman 测试 /health 与受认证的任务接口。
4. 构建 Docker 镜像，部署至自身服务器或合适的应用托管服务。
5. 生产域名解析到服务提供者的 HTTPS 入口；有效证书、反向代理、限流、访问日志脱敏。
6. 将审核域名下的 Agent Endpoint 填入市场注册表单，配置凭据引用、Schema、报价、并发、健康及数据声明。
7. 通过连通性和真实性测试、审核，再发布；创建真实任务验证从平台到服务方到成果的闭环。

Dockerfile 示意（实际依赖版本锁定并使用支持的运行时）：

```dockerfile
FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src/ ./src/
USER node
EXPOSE 3005
CMD ["node", "src/server.mjs"]
```

.dockerignore / .gitignore 至少排除 .env、.git、node_modules、密钥文件；本地运行示例：

```bash
docker build -t agent-provider:1.0 .
docker run -d --name agent-provider \
  --restart unless-stopped --env-file .env \
  -p 127.0.0.1:3005:3005 agent-provider:1.0
```

反向代理配置示意（域名与证书路径需替换并实际配置 TLS）：

```nginx
server {
    listen 443 ssl;
    server_name agent.example.com;
    ssl_certificate /path/fullchain.pem;
    ssl_certificate_key /path/privkey.pem;
    client_max_body_size 1m;
    location / {
        proxy_pass http://127.0.0.1:3005;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 90s;
    }
}
```

该部署为最小样例，正式环境需要凭据管理、日志、备份、状态持久化、健康检查、限额、供应链扫描及服务可用性验证。需要长时间运行的任务用 202 异步协议而不是延长 HTTP 到无限。容器本地文件不可作为唯一产物/幂等记录存储；使用持久数据库/对象存储。

### 9.4 平台与 provider 运维责任

| 责任 | 平台 | 服务提供者 |
| --- | --- | --- |
| 服务发现、注册及调度 | 负责 | 遵守协议 |
| 模型 API Key 与真实模型费用 | 仅自身内部调用 | 外部 Agent 自行承担 |
| 模型、工具、业务执行逻辑 | 不要求掌握 | 负责 |
| 请求认证与数据最小化 | 负责 | 校验与约束 |
| 调用与重试记录 | 负责 | 幂等、受理状态、合理错误 |
| 真实服务可用性 | 监测及隔离 | 运维与修复 |
| 成果授权、质量与交付 | 统一管理、核验 | 按约提供合法成果 |
| 奖励与积分 | 按平台规则处理 | 可查账单、申请核对 |
| 风险处置 | 禁用、审计、用户告警 | 配合调查及修复 |

## 10. 数据库设计（逻辑模型）

所有 ID 使用不透明 UUID/ULID；时间存 UTC；租户或 owner 级索引；生产 DDL 与 Prisma schema 由工程阶段冻结。

| 表名 | 核心字段 | 职责 |
| --- | --- | --- |
| users | id, email, password_hash, status, created_at | 身份 |
| roles / user_roles | role_id, user_id, scope | RBAC |
| developer_profiles | id, user_id, display_name, status, bio | 开发者 |
| agents | id, developer_id, name, type, visibility, status, current_version_id | Agent 主体 |
| agent_versions | id, agent_id, version, description, capability_schema, protocol, mode, price_version_id, limits_json, status | 发布快照 |
| agent_endpoints | id, agent_version_id, execute_url, health_url, status_template, cancel_template, verified_at | 预审地址 |
| agent_credentials | id, developer_id, secret_ref, auth_type, status, rotated_at | 凭据引用，不存明文 |
| agent_capabilities | agent_version_id, capability_id, input_schema, output_schema | 检索和匹配 |
| agent_pricing | id, agent_id, version, mode, credits, fee_rule | 报价版本 |
| agent_health_checks | id, agent_version_id, observed_at, status, latency_ms, reason | 健康探测 |
| agent_metrics | agent_id, window_start, counts, percentiles | 聚合指标 |
| jobs | id, owner_id, title, input_ref, status, budget, quote_id, created_at | 业务任务 |
| quotes / quote_items | id, job_id, agent_version_id, amount, expiry, fee_rule, status | 报价快照 |
| subtasks | id, job_id, capability_id, required, deps_json, input_schema | 子任务 |
| task_assignments | id, subtask_id, run_id, agent_version_id, score, status, accepted_at | 分配 |
| workflows / workflow_versions | id, owner_id, version, graph_json, status | 工作流快照 |
| runs | id, job_id, workflow_version_id/agent_version_id, status, started_at, finished_at | 单次业务执行 |
| node_runs | id, run_id, node_id, assignment_id, status, input_ref, output_ref | 节点运行 |
| agent_invocations | id, node_run_id, agent_version_id, idempotency_key, input_digest, external_task_id, status, deadline, lease_fence | 逻辑调用 |
| invocation_attempts | id, invocation_id, attempt_no, request_id, status_code, error_code, latency_ms, started_at | 网络尝试 |
| service_leases | id, invocation_id, agent_id, expires_at, fencing_token, status | 并发恢复 |
| webhook_events | agent_id, event_id, invocation_id, seq, payload_digest, status, received_at | 回调 Inbox |
| run_events | run_id, seq, type, payload_json, created_at | 运行事件 |
| artifacts | id, owner_id, run_id, storage_key, mime, size, sha256, scan_status | 成果 |
| credit_accounts | user_id, available, held, version | 用户积分 |
| credit_holds | id, job_id, run_id, amount, status, final_amount | 预留与结算 |
| credit_ledger | id, account_id, business_key, delta_available, delta_held, type | 追加流水 |
| developer_reward_ledger | id, developer_id, invocation_id, reward_points, business_key | 非现金贡献奖励 |
| outbox_events | id, aggregate_id, event_type, payload, status, attempts | 可靠派发 |
| reviews | job_id, agent_id, reviewer_id, rating, comment, status | 评价 |
| disputes | id, job_id, reason, evidence_ref, status, resolution | 争议 |
| audit_logs | id, actor_id, action, resource_id, reason, sanitized_metadata | 审计 |

### 10.1 主要关系

```mermaid
erDiagram
 USERS ||--o{ DEVELOPER_PROFILES : owns
 DEVELOPER_PROFILES ||--o{ AGENTS : provides
 AGENTS ||--o{ AGENT_VERSIONS : versions
 AGENT_VERSIONS ||--o{ AGENT_ENDPOINTS : routes
 USERS ||--o{ JOBS : publishes
 JOBS ||--o{ RUNS : executes
 JOBS ||--o{ SUBTASKS : contains
 RUNS ||--o{ NODE_RUNS : contains
 SUBTASKS ||--o{ TASK_ASSIGNMENTS : assigns
 AGENT_VERSIONS ||--o{ TASK_ASSIGNMENTS : selected
 NODE_RUNS ||--o{ AGENT_INVOCATIONS : calls
 AGENT_INVOCATIONS ||--o{ INVOCATION_ATTEMPTS : attempts
 RUNS ||--o{ ARTIFACTS : produces
 RUNS ||--o{ RUN_EVENTS : emits
 USERS ||--|| CREDIT_ACCOUNTS : owns
 CREDIT_ACCOUNTS ||--o{ CREDIT_LEDGER : records
 JOBS ||--o{ CREDIT_HOLDS : reserves
```

### 10.2 数据完整性与索引

- users.email 唯一（明确大小写规范）；agent_versions(agent_id, version)、agent_pricing(agent_id, version) 唯一。
- agent_invocations.idempotency_key 唯一，external_task_id 以 service/version 范围约束；同一 Invocation 的 attempt_no 唯一。
- webhook_events(agent_id, event_id)、run_events(run_id, seq)、credit_ledger.business_key、developer_reward_ledger.business_key 唯一。
- run/node 的终态转换由事务条件更新，金额字段使用整数并约束非负；流水禁止常规覆盖删除。
- 任务和产物 owner/ACL 索引；agents(status, visibility)、capability_id、健康状态、队列待处理状态、事件序号索引；高频监控历史可分区。
- 私有配置加密或存对象引用，密钥仅 secret_ref；保留历史版本、账单和审计，删除 Agent 不级联删除历史任务。
- 数据保留、用户删除及审计留存需分级，初始建议运行事件 30 天、普通产物 90 天，未完成任务与必要账单/争议不得提前删除，最终以评审规则为准。

## 11. 平台 API 与前端事件协议

### 11.1 API 清单

平台对外业务 API 前缀 /api/v1（与第 8 章服务方接口区分）。写入接口使用权限校验与 DTO 验证，关键创建/验收/充值替代操作使用 Idempotency-Key。分页列表支持 cursor/limit，按场景返回总数。

| 方法 | 路径 | 权限/用途 |
| --- | --- | --- |
| POST | /auth/register、/auth/login、/auth/logout | 认证 |
| GET / PATCH | /users/me | 自己资料 |
| GET / POST | /developers/me | 开发者查看/申请 |
| GET | /agents | 市场公开及授权服务 |
| GET | /agents/:id | 详情 |
| POST | /developer/agents | 创建草稿 |
| GET / PATCH | /developer/agents/:id | 自有服务配置 |
| POST | /developer/agents/:id/verify | 归属、网络及接口验证 |
| POST | /developer/agents/:id/test | 调试并返回测试 Run |
| POST | /developer/agents/:id/credentials | 安全凭据写入/更新，不返回明文 |
| POST | /developer/agents/:id/publish | 提交审核 |
| POST | /developer/agents/:id/pause | 暂停新分配 |
| GET | /developer/agents/:id/versions | 发布版本 |
| GET | /developer/agents/:id/metrics | 自有服务指标 |
| GET | /developer/invocations | 调用历史摘要 |
| GET | /developer/rewards | 贡献奖励 |
| POST | /jobs/quote | 匹配及服务报价 |
| GET / POST | /jobs | 列表及确认报价、创建 Job |
| GET | /jobs/:id | 任务、运行、成果概况 |
| POST | /jobs/:id/review | 验收通过/拒绝 |
| POST | /jobs/:id/retry | 重做申请及新的报价/Run |
| POST | /assignments/:id/accept | P1 开发者手动接受 |
| POST | /assignments/:id/decline | P1 开发者拒绝 |
| GET | /runs/:id | 执行快照 |
| GET | /runs/:id/events | SSE |
| POST | /runs/:id/cancel | 请求取消 |
| GET | /runs/:id/artifacts | 授权成果 |
| GET | /artifacts/:id/download | 授权限时下载 |
| GET / POST | /workflows | 模板/自定义工作流 |
| GET / PATCH | /workflows/:id | 草稿及版本 |
| POST | /workflows/:id/validate | 校验 |
| POST | /workflows/:id/publish | 发布快照 |
| GET | /credits/account | 可用/冻结 |
| GET | /credits/ledger | 消费与变动 |
| GET | /dashboard/stats | 账户角色范围内统计 |
| POST | /webhooks/agent/:agentId | P1 外部签名回调 |
| GET / POST | /disputes | P1 争议 |
| GET | /network | P2 授权网络关系 |
| GET | /office/state | P2 办公室状态快照 |
| GET | /admin/agents、/admin/runs、/admin/health | 管理 |
| POST | /admin/agents/:id/approve | 审核发布 |
| POST | /admin/agents/:id/disable | 风险禁用 |
| POST | /admin/invocations/:id/reconcile | 未知结果核对 |
| POST | /admin/credits/adjust | 有审计的积分调整 |

鉴权：短期会话或 Access Token + 可撤销刷新；敏感凭据写入走专用端点；普通用户不得访问任意 Endpoint 测试接口。错误结构包括 code、message、requestId，可选 details（脱敏）；区分 400、401、403、404、409、422、429、503。

### 11.2 报价及任务确认

```http
POST /api/v1/jobs/quote
Content-Type: application/json
```

```json
{
  "title": "生成卡通小猫图片",
  "mode": "auto",
  "requiredCapabilities": ["image.generate"],
  "input": {"prompt":"花园里的橘猫","style":"cartoon"},
  "budgetCredits": 200,
  "attachments": []
}
```

响应示例：

```json
{
  "quoteId": "quote_001",
  "expiresAt": "2026-12-19T19:00:00Z",
  "assignments": [
    {"agentId":"agent_image","version":1,"serviceCredits":100,"reason":"技能、价格符合"}
  ],
  "platformFeeCredits": 10,
  "quotedTotalCredits": 110,
  "dataRecipients": ["agent_image"],
  "requiresConfirmation": true
}
```

```http
POST /api/v1/jobs
Idempotency-Key: user-request-001
Content-Type: application/json
```

```json
{
  "quoteId": "quote_001",
  "budgetCredits": 200,
  "confirmedDataRecipients": ["agent_image"]
}
```

后端确认报价未过期、输入摘要未变化、发布版本状态与授权有效、账户额度足够，再事务性受理。HTTP 202 返回：

```json
{
  "jobId": "job_001",
  "runId": "run_001",
  "status": "QUEUED",
  "heldCredits": 200,
  "eventsUrl": "/api/v1/runs/run_001/events"
}
```

如果同一 idempotency key 对应不同请求内容则返回 409；报价过期/服务能力变更需重新报价，不隐式替换。API 受理成功不代表外部服务已成功执行。

### 11.3 SSE 事件契约

```json
{
  "eventId": "run_001-12",
  "sequence": 12,
  "type": "node.completed",
  "jobId": "job_001",
  "runId": "run_001",
  "nodeId": "image",
  "invocationId": "inv_001",
  "timestamp": "2026-12-19T18:30:00Z",
  "data": {
    "status": "SUCCEEDED",
    "artifactIds": ["artifact_001"]
  }
}
```

SSE wire 示例：

```text
id: 12
event: node.completed
data: {"runId":"run_001","nodeId":"image","status":"SUCCEEDED"}

```

| 事件 | 作用 |
| --- | --- |
| job.queued / run.started | 入队及运行开始 |
| assignment.accepted / rejected | 分配状态 |
| node.ready / node.started | 节点就绪/执行 |
| invocation.accepted / waiting | 第三方受理、异步等待 |
| invocation.retrying / uncertain | 安全重试、状态不明 |
| message.delta | P1 已审查可公开流式内容 |
| artifact.created | 产物可用 |
| usage.updated / credit.updated | 用量和积分 |
| node.completed / failed / skipped | 节点终态 |
| run.succeeded / failed / cancelled | 执行终态 |
| job.reviewing / completed / disputed | 验收状态 |

客户端以 seq 去重、先补历史后接实时，出现断档先补齐。事件 payload 只引用授权产物，禁止将整个外部响应或日志未经筛选推给用户。

### 11.4 工作流 JSON

```json
{
  "schemaVersion": 1,
  "name": "文案及图片生成",
  "nodes": [
    {"id":"start","type":"start","position":{"x":100,"y":0},"data":{}},
    {"id":"copy","type":"agent","position":{"x":100,"y":120},"data":{"agentId":"agent_copy","agentVersion":1,"inputMapping":{"prompt":"job.input.prompt"}}},
    {"id":"image","type":"agent","position":{"x":100,"y":240},"data":{"agentId":"agent_image","agentVersion":1,"inputMapping":{"prompt":"nodes.copy.output.text"}}},
    {"id":"end","type":"end","position":{"x":100,"y":360},"data":{}}
  ],
  "edges": [
    {"id":"e1","source":"start","target":"copy"},
    {"id":"e2","source":"copy","target":"image"},
    {"id":"e3","source":"image","target":"end"}
  ]
}
```

映射只使用白名单字段路径或类型安全转换，不 eval 任意字符串；position 属于展示数据。发布时冻结图与各服务版本、Schema、价格、权限，运行前复查兼容性；校验不同 provider 的输出数据可合法共享。

## 12. 安全、可靠性与非功能需求

本节为产品及工程安全要求，需要实现、测试及独立评审后方可公开第三方接入；不是任何防护已完成的承诺。

### 12.1 关键威胁与控制

| 风险 | 必须控制 | 阶段 |
| --- | --- | --- |
| SSRF / 私网探测 | 生产 HTTPS 域名及端口审核、所有 A/AAAA 解析校验、连接目标绑定已校验 IP、限制重定向（默认关闭）、网络出口阻止私网/保留地址/metadata；测试/健康/轮询/下载共用约束 | P0 |
| DNS rebinding | 每次连接复核目标并防 TOCTOU；通过受控代理保留 TLS 主机验证，不仅字符串检查 URL | P0 |
| 恶意 Endpoint / 归属冒充 | 域名控制权证据、人工审核、地址/协议变更重新验证 | P0 |
| 凭据泄露 | 密钥系统、传输加密、最小权限、日志脱敏、前端永不返回明文、禁止 URL 含凭据 | P0 |
| 越权访问 | 用户、开发者、管理员 RBAC + 资源级 ACL；附件访问验证 | P0 |
| Webhook 伪造/重放 | 原始字节签名验证、时间窗口、事件去重、归属校验 | P1 |
| Prompt Injection | 外部输入及输出视为数据，平台规划器不服从外部指令；操作授权、字段 Schema、预算约束 | P0/P1 |
| 恶意响应/产物 URL | 内容类型/实际格式/大小校验、隔离下载及扫描、授权预览，禁止自动执行 | P0 |
| XSS/SQL 注入 | 安全 Markdown、参数化查询、DTO 校验、输出编码 | P0 |
| 重复调用或重扣 | Invocation 幂等、DB 唯一约束、Outbox/Inbox、对账 | P0 |
| 资源耗尽 | 任务/用户/Agent/API 限流、最大步数、最大输入输出、超时、队列容量保护 | P0 |
| 恶意代码/高风险工具 | 默认禁止平台执行外部产物；内置代码沙箱和危险工具另行审批 | P0/P2 |
| 日志隐私泄露 | 只记录脱敏摘要、访问审计、用户数据最小化、保留期限 | P0 |
| 供应链及运维 | 依赖锁定和漏洞扫描、容器最小权限、备份与恢复演练、内部管理界面保护 | P0 |

SSRF 验收必须覆盖 localhost、IPv4/IPv6 私有及保留地址、编码/别名绕过、重定向、DNS 变化、云 metadata、任意协议及返回附件 URL；不得仅依赖正则或前端限制。隔离本地示例环境的允许网段不可用于生产注册。

### 12.2 数据安全与责任

- 外发前透明提示服务方、类别、字段与附件；仅按确认范围传输，不默认共享长期记忆或其他用户数据。
- 外部开发者声明数据处理与保留政策，平台对违规服务停用；用户可申请删除，涉及外部服务数据删除需联动服务方。
- 审计日志记录 actor、动作、资源、请求 ID、时间及脱敏原因；敏感操作双人审核或按权限配置。
- 真实支付、跨境数据处理及生产合规需按目标市场进行额外正式评审，本稿不作合规保证。

### 12.3 性能与稳定性目标（初始建议值）

| 指标 | 验收目标 |
| --- | --- |
| 平台 API 响应 | 不含外部 AI 调用，主要接口 P95 ≤ 500 ms；异步确认 ≤ 1 s，约定压测环境 |
| 实时状态 | 事件持久化到在线浏览器 P95 ≤ 2 s（正常网络） |
| MVP 并发 | 50 并发在线用户、10 逻辑并发 Run；受服务及模型限额约束 |
| 任务恢复 | Worker 重启可恢复或进入可解释状态；不重复结算 |
| 队列积压 | 可观测等待时长，按阈值告警及拒绝超额请求 |
| 可扩展 | API 无状态，Worker 独立扩容，服务级并发不随 Worker 实例数失控 |
| 备份恢复 | 数据库和对象存储定期备份，至少完成一次恢复演练；RPO/RTO 待运营评审 |
| 日志链路 | requestId、jobId、runId、nodeId、invocationId 串联 |
| 可访问性 | 键盘基础操作、可见焦点、文字与颜色双重状态表达 |
| 环境 | dev/staging/prod 隔离，测试密钥与真实凭据不得混用 |

### 12.4 可观测性与告警

监控 API P95、queue depth、oldest waiting、active leases、health success、invocation error/uncertain、webhook lag、SSE disconnect、storage scan failures、credit reconciliation mismatch。账务不一致、泄露风险、高比例未知结果及服务失联须告警。告警阈值、值班及 SLA 由上线评审确认。

## 13. 开发计划及交付物

### 13.1 里程碑

单人经验型全栈下的初步人天估算，假设从零开发、不含正式商业支付、复杂企业合规与长期运营；并行开发不等于简单按人数除法。

| 阶段 | 主要交付 | 依赖 | 人天 |
| --- | --- | --- | ---: |
| M1 基础工程 | Monorepo、Web/API、认证、数据库、Redis、环境 | 无 | 3–5 |
| M2 注册与 provider | Agent Registry、开发者中心、契约、三个真实示例、服务测试 | M1 | 5–8 |
| M3 核心调度 | Gateway、规则匹配、报价、Jobs、BullMQ、Outbox、同步/异步/轮询 | M2 | 7–11 |
| M4 MVP 闭环 | 固定串并行、SSE、成果、积分、验收、基础监控、健康 | M3 | 6–10 |
| M5 MVP 验收上线 | 安全、并发、幂等与恢复测试、部署指南 | M4 | 4–7 |
| M6 P1 协作增强 | React Flow、AI Planner、评审、回调、熔断与争议 | M5 | 10–17 |
| M7 P2 特色及生态 | 关系图、办公室、SDK/A2A、可选托管模式按裁剪交付 | M6 | 11–20 |

P0 合计 25–41 人天；包含 M6/M7 的建议范围约 46–78 人天，复杂的托管 Agent、完整 SDK、全部高级视觉功能可能超出该估算。上线形态、服务接入量与团队规模确认后重新排期。

### 13.2 研发任务清单

**前端**
- [ ] 路由、统一布局、权限、通用错误与状态反馈。
- [ ] Agent 市场、详情、服务卡片、能力筛选。
- [ ] 开发者中心、注册表单、凭据掩码、接口测试、版本及审核。
- [ ] Jobs 发布/报价/接受、任务详情和成果。
- [ ] SSE、快照补齐、状态与节点运行图。
- [ ] 积分及奖励、Dashboard、管理审核和监控。
- [ ] P1 React Flow 编辑器、争议界面与详细指标。
- [ ] P2 G6 网络、原创像素办公室及减少动画模式。

**后端与 AI**
- [ ] 用户认证、角色和 ACL、数据库迁移。
- [ ] Agent Registry、能力 Schema、版本、Endpoint 审核、凭据。
- [ ] Gateway transport、认证、出站边界与 legacy adapter。
- [ ] Scheduler、报价快照、并发租约、匹配与 Assignment。
- [ ] BullMQ dispatch/poll/health、Outbox、状态机与未知结果核对。
- [ ] Provider 独立样例、真实模型调用、可持久化幂等、Docker。
- [ ] 串并行依赖、运行事件、产物安全存储。
- [ ] 积分冻结/结算/对账、奖励、验收与审核。
- [ ] P1 Planner/Reviewer、动态条件图、Webhook inbox、安全熔断/切换。
- [ ] P2 A2A 适配、SDK 与可选内置 Runtime。

**运维及测试**
- [ ] dev/staging/prod 分离、CI、镜像构建、依赖扫描。
- [ ] TLS、出站网络策略、密钥管理、数据库/Redis 持久化与备份。
- [ ] 单元、契约、集成、E2E、端点安全、并发及故障模拟测试。
- [ ] 模型开销限制、服务监控、告警、对账及恢复演练。

### 13.3 交付物

1. V2.0 PRD、评审决策、需求编号与测试追踪矩阵。
2. 原创 UI 原型、交互及视觉规范。
3. 平台 Web、API、Worker 源码，Prisma schema 与迁移。
4. 三种 provider 能力示例独立源码、Dockerfile、无密钥环境模板、运行说明。
5. 平台 OpenAPI、外部接入协议、JSON Schema、SSE/Webhook 事件契约。
6. 自动化测试、联调及验收结果、安全测试与恢复记录。
7. 容器部署、监控、运维、告警、备份及对账说明。
8. 真实模型端到端演示与模拟故障演示、后续 P1/P2 清单。

## 14. 验收标准与测试追踪

以下为要求的通过条件，不代表已执行测试。P0 所有标记用例应通过后才可开放受审核服务，P1/P2 按里程碑验收。

| ID | 对应需求 | 用例 | 通过标准 | 阶段 |
| --- | --- | --- | --- | --- |
| AT-01 | FR-01 | 注册、登录、登出 | 未认证拒绝；停用账号不能发新任务 | P0 |
| AT-02 | FR-01/20 | 角色与对象越权 | A 无法读取 B 数据，开发者不能篡改他人配置 | P0 |
| AT-03 | FR-02 | 独立服务部署 | 从示例项目按指南启动并通过健康/认证测试 | P0 |
| AT-04 | FR-02/05 | 真实 AI 能力 | 三类示例注册；至少真实文本及图片调用返回有效成果 | P0 |
| AT-05 | FR-03 | 注册/发布/版本 | 审核后可发现，旧 Run 保持版本，暂停阻止新分配 | P0 |
| AT-06 | FR-04 | 服务凭据错误 | 认证失败，不能上架，不泄露密钥 | P0 |
| AT-07 | FR-04/05 | 输入输出契约 | 非法 Schema/响应拒绝且错误可解释 | P0 |
| AT-08 | FR-05 | 视频兼容接口 | messages→text 正确标准化，未知状态不盲重试 | P0 |
| AT-09 | FR-06/08 | 市场匹配 | 公开可搜索，私有隔离，超预算/离线/无能力排除 | P0 |
| AT-10 | FR-07/14 | 任务报价及确认 | 过期报价拒绝；有效确认冻结一次并返回 Run ID | P0 |
| AT-11 | FR-07/09 | 重复提交 | 同 key 同内容返回同 Job，内容变化冲突 | P0 |
| AT-12 | FR-09 | 后台任务 | 浏览器关闭后继续，重开状态一致 | P0 |
| AT-13 | FR-05/09 | 同步调用 | 响应通过校验后写入成果，不直接信任原始数据 | P0 |
| AT-14 | FR-05/09 | 异步 202 | 保存外部 ID、轮询恢复、释放 Worker slot、逻辑占用保留 | P0 |
| AT-15 | FR-09 | 429 或确定未受理 | 有限退避、遵守策略、同键重试 | P0 |
| AT-16 | FR-09/10 | 超时状态不明 | 核对或人工标记未知，不重复派单/扣费 | P0 |
| AT-17 | FR-09 | Worker 崩溃 | 租约恢复或进入可解释状态，终态不重复写入 | P0 |
| AT-18 | FR-08/10 | 多 Worker 并发 | Agent 全局并发不越限，满载进入排队 | P0 |
| AT-19 | FR-10 | 健康与下架 | 故障隔离、恢复经检测，服务禁用阻断新调用 | P0 |
| AT-20 | FR-11 | 串行、并行与汇合 | 依赖顺序正确，并行独立，必需失败阻断下游 | P0 |
| AT-21 | FR-11 | 工作流恢复 | 已成功节点不重复执行，旧版本保持 | P0 |
| AT-22 | FR-13 | SSE 重连 | 按序补齐或快照恢复，无重复和终态回退 | P0 |
| AT-23 | FR-13 | 产物权限与安全 | 授权预览下载，恶意 URL/文件被隔离，越权拒绝 | P0 |
| AT-24 | FR-14 | 并发积分冻结 | 无超扣负余额，事务中止不留下孤儿冻结 | P0 |
| AT-25 | FR-14 | 结算、退款、奖励 | 同事件多次处理只生效一次，账户和流水可对账 | P0 |
| AT-26 | FR-15 | 验收、拒绝及重做 | 拒绝留原因；重做新 Run；费用按确认规则结算 | P0 |
| AT-27 | FR-16/20 | 看板、审计 | 统计可追溯，后台敏感操作有审计 | P0 |
| AT-28 | FR-04/05/13 | SSRF/凭据/内容攻击 | 私网、metadata、IPv6、DNS、重定向、附件绕过拒绝，密钥未暴露 | P0 |
| AT-29 | FR-07/05 | 数据外发授权 | 未授权附件不发送，服务切换超范围重新确认 | P0 |
| AT-30 | FR-09 | 取消任务 | 停止后续调用；外部未确认取消时诚实标明，最终核对与释放 | P0 |
| AT-31 | 全部 | 部署及恢复 | 干净环境启动、健康检查、备份恢复、容量目标及主要 E2E 通过 | P0 |
| AT-32 | FR-05/13 | Webhook 签名及重放 | 伪造拒绝；重复合法事件不重扣；乱序无回退 | P1 |
| AT-33 | FR-10 | 熔断/切换 | 故障隔离及半开恢复；不明确结果不自动切换 | P1 |
| AT-34 | FR-11/12 | 可视化编辑/动态规划 | 非法图拒绝，发布版本固定，编辑态运行态隔离 | P1 |
| AT-35 | FR-15 | 评估及争议 | 独立评估、人工审核、理由与账单一致 | P1 |
| AT-36 | FR-17 | 关系网络 | 边关联真实授权记录，无私有关系泄漏 | P2 |
| AT-37 | FR-18 | 像素办公室 | 动画与事件同步，重连恢复，不伪造对话 | P2 |
| AT-38 | FR-19 | 内部外部协作 | 适配器协议一致，模型和服务凭据隔离 | P2 |

### 14.1 MVP 演示脚本

- 开发者 A 在独立 provider 服务部署三个 Agent 接口（例如文案/图像/代码）。
- 登录开发者中心，验证域名、凭据及接口，注册三种 Agent 并审核发布。
- 用户 B 在市场查看服务报价与能力，发布图片任务，确认数据授权与预算。
- 服务匹配、积分冻结、BullMQ 异步派发，Gateway 调用外部 API。
- 通过 SSE 观察运行状态，查看真实生成产物、验收、查看积分及开发者贡献奖励。
- 使用固定模板将文案结果传给图片 Agent，展示两个独立 Agent 的执行链。
- 模拟短暂不可用、未知结果、重复事件及断网；观察合理恢复、无重复结算。
- 平台管理端查询健康状态、事件及审计；后续 P2 展示同一真实事件驱动关系图和办公室。

## 15. 待确认决策及主要风险

| 项目 | 本稿默认值 | 影响 |
| --- | --- | --- |
| 对外接入范围 | P0 受审核开发者/域名，非无门槛公开 | 安全、运营 |
| Agent 定价 | 免费/固定积分报价 | 账务、安全重试 |
| 贡献奖励 | 非现金贡献积分，独立账簿 | 经济模型 |
| 模型供应商 | provider 自选；首批真实文本/图片模型 | 成本与示例 |
| 主动接单 | P0 自动，P1 手动邀请 | Assignment 状态 |
| 任务确认 | 手动验收，无默认自动扣费 | 流程、冻结期限 |
| 数据外发 | 用户按服务确认，切换重新校验 | 匹配与隐私 |
| 异步协议 | P0 轮询，P1 webhook/stream | 调度成本 |
| 运行期限与计费 | 失败未交付部分不计费，实际成功可交付部分按声明处理 | 争议与 SLA |
| 编排器 | P0 DAG 状态机，后续 LangGraph 评估 | 技术深度、恢复 |
| 视觉效果 | 原创网络和像素办公室，P2 | 前端投入 |
| 真实支付 | 不做；未来另行评估 | 商业及合规 |
| 数据保留/容量/工期 | 本稿初始值 | 基础设施与运营 |

主要风险：不可控第三方可用性、真实输出不确定、远程状态未知、价格与服务能力变化、重复副作用、接口安全与隐私、跨服务 Schema 不兼容、模型成本及过度扩展。采用白名单审核、真实接入测试、版本化契约、预算控制、幂等和人工核对、分级交付缓解。

---

## 16. 最终产品原则

**Agent 拥有者提供服务，任务发布者提供目标与预算，平台提供注册发现、匹配调度、协议网关、治理、协作、成果和积分账本。** 平台托管 AI 执行是一种可选服务来源，而不是所有 Agent 的必经路径。

优先跑通“开发者独立部署 → 服务注册审核 → 市场发现 → 发布任务 → 异步调度 → 外部 Agent 执行 → 实时状态 → 成果验收 → 积分结算”，再补齐复杂工作流、生态和特色可视化。保留 V1.0 供未来低代码托管 Agent 参考。
