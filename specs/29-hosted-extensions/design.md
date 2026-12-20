# 29 平台托管扩展：知识库、MCP 与长期记忆（P2） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD、现有代码与前序目录设计。

- 数据库：PostgreSQL + Prisma（来源：`packages/database`）；向量 pgvector 为新依赖（待确认）。
- 文件：对象存储与 artifact 扫描（来源：01 存储实现、14 设计）。
- 嵌入：28 Model Gateway（来源：28 设计）。
- 工具注册：`packages/tools` 注册中心（来源：04 实现）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。
- 受控出站：09 `SafeHttpClient`（IP 策略、固定解析、禁止重定向）（来源：09 设计）。
- 凭据：08 信封加密（来源：08 设计）。
- 工具注册中心与网关：`packages/tools`（来源：04 实现）。
- internal Agent 版本工具授权：28（来源：28 设计）；等待确认状态复用 21/24 的等待机制（来源：21、24 设计）。
- Runtime 与 Model Gateway：28（来源：28 设计）；向量能力：29（来源：29 设计）。
- 验收面板：16（来源：16 设计）。
- 网关请求构建：09（用于验证外部请求不含记忆）（来源：09 设计）。

## 设计项

- [ ] DES-001 数据模型与文档处理（关联 REQ-001）
  - 实现方案：`knowledge_bases(id, ownerId, name, status)`、`kb_documents(id, kbId, storageKey, status, error)`、`kb_chunks(id, documentId, kbId, content, embedding vector)`；Worker `kb-ingest` 解析 → 切片 → 批量嵌入。
  - 涉及文件：schema/迁移、`apps/api/src/knowledge/*`、`apps/worker/src/jobs/kb-ingest.ts`（新增）。
  - 接口与数据变化：知识库与文档接口。
  - 验证方式：`kb-ingest.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 检索工具（关联 REQ-002）
  - 实现方案：`kb.search` 工具定义注册到 `packages/tools`；执行上下文注入允许的 kbIds；SQL `WHERE kb_id = ANY($allowed) AND status='READY' ORDER BY embedding <=> $q LIMIT $k`。
  - 涉及文件：`packages/tools/src/builtin/kb-search.ts`（新增）。
  - 接口与数据变化：无公开接口。
  - 验证方式：`kb-search.int-spec.ts`（越权、注入）。
  - 完成证据：待开发
- [ ] DES-003 删除与页面（关联 REQ-003、REQ-004）
  - 实现方案：删除服务（事务删切片 + 异步删对象）；开发者中心知识库页面。
  - 涉及文件：`apps/api/src/knowledge/delete.ts`、`apps/web/src/pages/developer/knowledge/*`（新增）。
  - 接口与数据变化：`DELETE` 接口。
  - 验证方式：`kb-delete.int-spec.ts`、`e2e/knowledge.spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 MCP 客户端与服务器注册（关联 REQ-005）
  - 实现方案：`packages/tools/src/mcp/client.ts`：MCP JSON-RPC over Streamable HTTP，底层 fetch 替换为 SafeHttpClient；`McpServer(id, ownerId, url, credentialId, status)`。
  - 涉及文件：`packages/tools/src/mcp/*`、`apps/api/src/developer/mcp-servers/*`（新增）、schema。
  - 接口与数据变化：MCP 服务器接口。
  - 验证方式：`mcp-client.spec.ts`、`mcp-ssrf.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-005 工具发现、动态注册与锁定（关联 REQ-006）
  - 实现方案：`McpTool(serverId, name, inputSchema, schemaDigest, risk, enabled, approvedAt)`；工具注册中心支持动态来源 `mcp:{serverId}:{name}`；调用前比对摘要。
  - 涉及文件：`packages/tools/src/registry.ts`（修改）、`packages/tools/src/mcp/tool-adapter.ts`（新增）。
  - 接口与数据变化：工具发现/启停接口。
  - 验证方式：`mcp-tools.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-006 高风险审批与运行时确认（关联 REQ-007）
  - 实现方案：管理端审批接口；Runtime 遇高风险工具时挂起（NodeRun WAITING_CONFIRMATION + 确认请求），确认后恢复执行。
  - 涉及文件：`apps/api/src/admin/mcp-approvals.*`、`packages/agent-runtime/src/executor.ts`（修改）。
  - 接口与数据变化：`POST /admin/mcp-tools/:id/approve`、`POST /runs/:id/confirmations/:cid`。
  - 验证方式：`mcp-high-risk.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-007 页面（关联 REQ-008）
  - 实现方案：开发者 MCP 页、管理审批页、任务详情确认卡片。
  - 涉及文件：`apps/web/src/pages/developer/mcp/*`、`apps/web/src/pages/admin/mcp/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/mcp.spec.ts`。
  - 完成证据：待开发
- [ ] DES-008 授权与存储（关联 REQ-009、REQ-011）
  - 实现方案：`memory_settings(userId, agentId, enabled, retentionDays)`、`memory_items(id, userId, agentId, content, embedding, expiresAt)`；定时清理任务。
  - 涉及文件：schema、`apps/api/src/memory/*`、`apps/worker/src/jobs/memory-expiry.ts`（新增）。
  - 接口与数据变化：设置与条目接口。
  - 验证方式：`memory.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-009 Runtime 读写（关联 REQ-010）
  - 实现方案：Runtime 执行前按 (userId, agentId) 检索；完成后生成提议条目存为待确认；16 验收通过时展示并确认。
  - 涉及文件：`packages/agent-runtime/src/memory.ts`（新增）、`apps/api/src/acceptance/*`（修改）。
  - 接口与数据变化：`POST /jobs/:id/memory-proposals/confirm`。
  - 验证方式：`memory-runtime.int-spec.ts`（隔离与外部请求检查）。
  - 完成证据：待开发
- [ ] DES-010 页面（关联 REQ-012）
  - 实现方案：`/account/memory`、验收面板区块。
  - 涉及文件：`apps/web/src/pages/account/memory/*`（新增）、`apps/web/src/features/acceptance/*`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/memory.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
