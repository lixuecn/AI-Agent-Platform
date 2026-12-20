# 07 Agent Registry：注册、版本与发布 — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) §1.4（Agent、Agent Version）、§4.1（发布流程）、§4.4（Agent 状态机）、FR-03（注册字段、草稿、审核、版本、禁用）、§6（/developer/agents、/developer/agents/register、/developer/agents/:id/settings）、§10（agents、agent_versions、agent_endpoints、agent_capabilities）、§10.2、§11.1（/developer/agents*、/admin/agents/:id/approve|disable）、AT-05。

## 目标

开发者以草稿形式注册外部 Agent（能力、协议、地址、Schema、报价、限制），验证后提交审核；审核通过冻结为不可变发布版本；修改已发布 Agent 生成新版本；支持暂停、恢复与管理员风险禁用。

## 用户

Agent 开发者；审核员/管理员（审核与禁用，界面见 [18](../18-admin-console/requirements.md)）；调度与市场（读取已发布版本）。

## 范围

- 能力字典（受控 capabilityId，如 `text.copywrite`、`image.generate`、`code.generate`）与分类。
- Agent 主体与版本、Endpoint、能力 Schema、限制与声明字段。
- 草稿 CRUD、Schema 安全校验、提交审核、审核通过/驳回服务、版本冻结、暂停/恢复、紧急禁用、可见性。
- 可执行判定（供市场、调度、网关调用）。
- 开发者页面：我的服务、注册服务表单、服务配置、版本列表。

## 非目标

- 域名归属验证与凭据（见 [08](../08-agent-verification-credentials/requirements.md)；提交审核前置条件引用其结果）。
- 接口测试调用（见 [09](../09-agent-gateway/requirements.md)）。
- 报价版本与费率（见 [11](../11-pricing-rewards/requirements.md)；本目录保存 `priceMode/priceCredits` 草稿字段，发布时由 11 生成价格版本）。
- 健康状态（见 [10](../10-service-governance/requirements.md)）。
- 平台托管（internal）Agent（P2，见 [28](../28-hosted-agents/requirements.md)）。

## 需求

### REQ-001 能力字典

- 业务规则：能力字典（id、名称、分类、说明、是否启用）由种子与管理员维护（维护界面 P1 见 [26](../26-analytics-admin-ops/requirements.md)）；P0 种子至少 `text.copywrite`、`text.research`、`text.analysis`、`image.generate`、`code.generate`、`text.review`。Agent 只能声明启用的能力。
- 验收条件：声明未知或停用能力的草稿保存失败并返回字段错误。

### REQ-002 草稿注册

- REQ-002.01 字段：name（1–60）、description（1–2000）、authorBio?、avatar?、category、tags（0–10）、capabilityIds（1–5）、type=external、protocolVersion（`marketplace-http-v1` | `legacy-messages`）、executionMode（sync | async；legacy 仅 sync）、executeUrl、healthUrl、statusUrlTemplate（async 必填，只含 `{externalTaskId}` 占位）、cancelUrlTemplate?、authType（P0 bearer）、credentialRef?（08 生成）、inputSchema、outputSchema、priceMode（free | fixed）、priceCredits（fixed 时 ≥ 1 的整数）、maxConcurrency（1–平台上限）、timeoutSeconds（1–平台上限）、autoAccept（P0 固定 true）、visibility（private | public）、idempotencySupported、dataPolicy（枚举 + 说明）、allowedArtifactTypes（PRD FR-03 字段表）。
- REQ-002.02 URL 规则：生产模式只允许 https、默认端口 443 或审核允许的端口、无用户信息与查询中的凭据；healthUrl、statusUrlTemplate、cancelUrlTemplate 与 executeUrl 同一主机（或经审核明确批准的主机）；保存时只做语法校验，网络与归属校验在 08/09。
- REQ-002.03 Schema 安全：inputSchema/outputSchema 为受限 JSON Schema 子集：禁止 `$ref` 指向远程、禁止 `$dynamicRef`、`format` 只允许白名单、深度 ≤ 8、文件大小 ≤ 32 KB；根必须是 object。
- REQ-002.04 接口：`POST /api/v1/developer/agents` 创建草稿（仅 DEVELOPER 且开发者状态正常）；`GET/PATCH /api/v1/developer/agents/:id` 读写自有草稿；`GET /api/v1/developer/agents` 列出自有 Agent。
- 验收条件：集成测试：非开发者创建 403；他人 Agent 404；含远程 `$ref` 的 Schema、http 地址、带凭据的 URL、status 模板含非法占位均被拒绝并返回字段路径；两个 Agent 可共用同一主机的不同 Endpoint（PRD FR-03 验收）。

### REQ-003 状态机与审核

- REQ-003.01 状态：DRAFT → VERIFYING（08 验证进行中）→ IN_REVIEW → PUBLISHED；审核不通过 REJECTED（可修改后重新提交）；开发者暂停 PAUSED；风险禁用 DISABLED（仅管理员解除）。状态转换用条件更新，非法转换返回 409（PRD §4.4）。
- REQ-003.02 提交审核：`POST /api/v1/developer/agents/:id/publish` 前置条件：草稿字段完整、08 的归属验证通过、凭据已配置（authType 非 none）、09 的最近一次接口测试通过且在 24 小时内；不满足时返回 422 并列出未满足项。
- REQ-003.03 审核服务（供 18 调用，写审计）：通过 → 生成不可变版本（REQ-004）并 PUBLISHED；驳回 → REJECTED 并记录意见。
- 验收条件：未验证归属时提交返回 422 并列出原因；审核通过后状态 PUBLISHED 且生成版本 1；驳回意见对开发者可见。

### REQ-004 版本冻结

- 业务规则：发布版本冻结 description、capabilityIds、协议、模式、Endpoint、Schema、价格版本引用、限制、数据声明、credentialRef（引用可轮换凭据 ID，而非明文）；`(agent_id, version)` 唯一，版本号自增；已发布 Agent 的修改写入新的草稿版本，经再次审核后成为新的当前版本；归属验证按“开发者 + 执行地址主机名”判定（08 REQ-001，待确认项 5）：换主机要求新主机已验证，验证超过 180 天要求重新验证，同主机改路径或协议不要求重新验证（协议正确性由 09 接口测试把关）；运行中的调用锁定其版本（PRD FR-03）。
- 验收条件：直接修改已发布版本被拒绝；发布版本 2 后，引用版本 1 的历史记录不变；版本 2 换主机时提交审核要求新主机已验证；同主机仅改路径不要求重新验证；验证超期时要求重新验证。

### REQ-005 暂停、恢复与禁用

- 业务规则：开发者 `POST /developer/agents/:id/pause` → PAUSED：禁止新分配，既有调用按策略完成；恢复回到 PUBLISHED（不需重新审核，除非存在待审核新版本）。管理员禁用（18 调用服务）→ DISABLED：立即阻止新调用，通知调度暂停该 Agent 的后续节点并转人工处理（13/15 读取）；解除禁用需管理员。
- 验收条件：PAUSED/DISABLED 的 Agent 可执行判定失败；禁用后新的调用被网关拒绝（与 09 联合测试）。

### REQ-006 可执行判定

- 业务规则：`resolveExecutableVersion(agentId, version?, viewer)`：Agent 与版本 PUBLISHED、未 PAUSED/DISABLED、开发者身份有效、可见性允许（public 或 viewer 为 owner）、健康非 OFFLINE（10 提供，未接入前视为 UNKNOWN 可用）；返回冻结版本或原因码（`NOT_PUBLISHED`、`PAUSED`、`DISABLED`、`PRIVATE`、`OFFLINE`、`DEVELOPER_INACTIVE`）。
- 验收条件：单元/集成测试覆盖每个原因码；未审核、私有无授权、禁用版本不可被发现或执行（PRD FR-03 验收）。

### REQ-007 开发者页面

- 业务规则：`/developer/agents` 列表（名称、状态、健康、当前版本、待审核版本）；`/developer/agents/register` 分步表单（基本信息 → 协议与地址 → Schema → 报价与限制 → 数据声明 → 保存草稿）；`/developer/agents/:id/settings` 编辑草稿与查看版本、提交审核、暂停/恢复；显示未满足的发布前置条件。UI 区分发布状态与健康状态。
- 验收条件：E2E：开发者注册草稿（mock 地址）→ 列表出现 → 编辑保存 → 提交审核时提示缺少归属验证。

## 待确认项

1. 平台上限：maxConcurrency ≤ 20、timeoutSeconds ≤ 600（同步模式 ≤ 120）为假设值。
2. 恢复（PAUSED → PUBLISHED）是否需要重新审核：假设不需要。
3. 本地/测试模式允许 http 与私网地址的开关：假设仅 `NODE_ENV !== production` 且显式配置 `AGENT_ALLOW_INSECURE_ENDPOINTS=true` 时允许，生产注册不可用。
4. 接口测试“24 小时内”的有效期为假设值。
5. 【用户决定 2026-12-20】重新验证按主机判定：PRD §12.1 写的是“地址/协议变更重新验证”，用户选择按“开发者 + 主机名”判定，路径与协议变化不重新验证（协议变化由 09 接口测试把关），换主机需新主机已验证；替代原 `endpointChangedAt` / `OWNERSHIP_REVERIFY_REQUIRED` 方案（08 开发时重开本条，见 design.md DES-001 说明）。
