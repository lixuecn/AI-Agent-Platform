# 19 MCP 接入与高风险工具（P1） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 工具接入：MCP（P1）（来源：PRD §7.1）；MCP 工具描述与结果为不可信外部输入；高风险工具默认关闭；代码运行隔离沙箱（来源：PRD FR-06）。
- SSRF：入口校验、出口限制、重定向检查、私网阻断（来源：PRD §10）。
- 代码位置：工具注册与 MCP adapter 放 `packages/tools`（来源：PRD §7.4）。
- 可复用模块：04 `ToolRegistry`、`ToolGateway`、`tools` 表（[04 design](../04-tool-registry/design.md)）；15 的暂停/恢复（WAITING 状态、Outbox 重新投递、`Command({resume})`）；13 管理端布局与审计；06 发布校验。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 数据模型（关联 REQ-001、REQ-002）
  - 实现方案：`McpServer`：id、slug（唯一）、name、endpoint、credentialRef?、timeoutMs、enabled、lastTestAt?、lastTestResult Json?、createdAt。`Tool` 表扩展：`source`（BUILTIN/MCP）、`mcpServerId?`、`requiresApproval Boolean`、`grantScope`（ALL/USERS）、`discoverySnapshot Json?`。`ToolUserGrant`（toolId、toolVersion、userId）。
  - 涉及文件：`packages/database/prisma/schema.prisma`（修改）、迁移。
  - 接口与数据变化：新增 2 张表，`tools` 增加列。
  - 验证方式：`mcp-constraints.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 SSRF 防护与 MCP 客户端（关联 REQ-001）
  - 实现方案：`packages/tools/src/net/safe-fetch.ts`：`dns.lookup(all)` 检查全部地址不在私网/回环/链路本地/CGNAT/元数据范围（`ipaddr.js`），以解析得到的 IP 建立连接（固定 IP 防 DNS 重绑定，设置 Host/SNI），`redirect: 'manual'` 并对每次重定向重复校验（最多 3 次）；开发白名单 `SSRF_ALLOWLIST`。`McpClientAdapter` 基于 `@modelcontextprotocol/sdk` 的 Streamable HTTP 客户端，传入 safe-fetch；`testConnection`、`listTools`、`callTool`（结果转为文本并截断，标记不可信）。
  - 涉及文件：`packages/tools/src/net/safe-fetch.ts`、`packages/tools/src/mcp/{client.ts,discovery.ts,mcp-tool.ts}`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`safe-fetch.spec.ts`（私网、重定向到私网、DNS 返回多地址含私网）；`mcp-client.int-spec.ts`（本地模拟 MCP Server）。
  - 完成证据：待开发
- [ ] DES-003 管理接口与动态注册（关联 REQ-001、REQ-002）
  - 实现方案：`AdminMcpController`：`GET/POST /admin/mcp-servers`、`PATCH /admin/mcp-servers/:id`、`POST /admin/mcp-servers/:id/{test,discover,enable,disable}`；`AdminToolsController`：`GET /admin/tools`、`PATCH /admin/tools/:id/:version`（风险、确认、授权范围、启用）、`PUT /admin/tools/:id/:version/users`。发现：对比快照哈希，变化则 `version+1` 插入禁用记录。运行时注册表：`DynamicToolRegistry` 在 Worker/API 中按需从数据库加载 MCP 工具定义（缓存 60 秒），执行委托 `McpClientAdapter.callTool`。网关授权增加：`grantScope=USERS` 时校验 Agent owner 在授权表；Server 停用视为工具禁用。描述清洗 `sanitizeExternalText()`。`GET /tools` 按授权范围过滤；06 发布校验检查工具可用于 owner。
  - 涉及文件：`apps/api/src/admin/{admin-mcp.controller.ts,admin-tools.controller.ts}`、`packages/tools/src/{dynamic-registry.ts,sanitize.ts}`（新增）；`packages/tools/src/gateway.ts`、`apps/api/src/tools/tools.service.ts`、`apps/api/src/agents/agent-config.validator.ts`（修改）。
  - 接口与数据变化：管理端 MCP 与工具接口。
  - 验证方式：`admin-mcp.int-spec.ts`、`tool-grants.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 人工确认（关联 REQ-003）
  - 实现方案：网关遇到 `requiresApproval` 工具时抛出 `ApprovalRequired{callKey, toolId, argsSummary}`；单 Agent 执行器（05）与工作流节点捕获后保存检查点：单 Agent Run 也包装为单节点 LangGraph 图，与工作流共用 interrupt/checkpoint 恢复机制；Run → WAITING，事件 `tool.approval_required`；`POST /runs/:id/tool-calls/:callId/approval {decision}`（owner）→ 写入决定 → Outbox 重新投递；恢复后已批准则执行（幂等键防重复），拒绝则返回 `TOOL_CALL_REJECTED`；恢复器处理超时。
  - 涉及文件：`packages/tools/src/gateway.ts`、`packages/agent-runtime/src/executor.ts`（修改）、`packages/agent-runtime/src/graph-wrapper.ts`、`apps/api/src/runs/tool-approval.controller.ts`、`apps/web/src/features/runs/ToolApprovalCard.tsx`（新增）。
  - 接口与数据变化：`POST /runs/:id/tool-calls/:callId/approval`；事件 `tool.approval_required`；`tool_calls.status` 增加 PENDING_APPROVAL/REJECTED。
  - 验证方式：`tool-approval.int-spec.ts`（批准、拒绝、超时、恢复不重复）；`e2e/tool-approval.spec.ts`。
  - 完成证据：待开发
- [ ] DES-005 代码沙箱（关联 REQ-004）
  - 实现方案：`code.run` 内置工具，使用 `isolated-vm`：每次调用新建 `Isolate({memoryLimit: 64})`，上下文只注入 `input`（`ExternalCopy`）与受限 `console.log`（累积到 64 KB），`script.run({timeout: 5000})`；不注入 `require`、`process`、`fetch`；在 Worker 内独立的子进程池中运行（隔离原生崩溃，子进程以低权限用户运行可在部署时配置）。
  - 涉及文件：`packages/tools/src/builtin/code-run.ts`、`apps/worker/src/sandbox/{pool.ts,child.ts}`（新增）。
  - 接口与数据变化：新增工具 `code.run`（默认禁用）。
  - 验证方式：`code-run.int-spec.ts`（超时、内存、fs/fetch/env 不可用、输出截断）。
  - 完成证据：待开发
- [ ] DES-006 页面（关联 REQ-005）
  - 实现方案：`/tools` 开发者视图；管理端 `/admin/mcp-servers`、`/admin/tools`（审核 Drawer 展示经转义的描述与 schema，标注“外部内容”）。
  - 涉及文件：`apps/web/src/features/tools/*`、`src/pages/Tools.tsx`、`src/pages/admin/{McpServers,ToolsAdmin}.tsx`（新增）、`src/router.tsx`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/mcp-tools.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. **PRD 之外的依赖**：`@modelcontextprotocol/sdk`（MCP 官方 SDK）、`ipaddr.js`（IP 范围判断）、`isolated-vm`（JS 沙箱，原生模块，需构建环境）。
2. 单 Agent Run 的暂停恢复改为“单节点图”实现，会修改 05 执行器的外层结构（不改变循环逻辑），需确认。
3. 沙箱与 stdio：同 requirements.md。
