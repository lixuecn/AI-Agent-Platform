# 27 长期记忆（P2） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 长期记忆 P2：用户授权、查看、删除、保留期限；删除同步清理索引；外部文本不作为系统指令（来源：PRD FR-12、§10）。
- 可复用模块：18 的 `EmbeddingProvider`、pgvector（[18 design](../18-knowledge-base/design.md)）；05 运行时消息组装（不可信内容隔离）与结构化输出；10 验收通过事件；06 Agent 配置 schema；02 脱敏规则。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 数据模型（关联 REQ-001、REQ-003）
  - 实现方案：`MemoryConsent`（userId、agentId、mode（AUTO/CONFIRM）、retentionDays、createdAt、revokedAt?；主键 (userId, agentId)）；`MemoryItem`（id、userId、agentId、content、sourceJobId?、status（ACTIVE/PENDING_CONFIRM）、embedding vector、expiresAt、createdAt、updatedAt；索引 (userId, agentId, status) 与 HNSW）。Agent 配置 schema 增加 `memory: {enabled: boolean}`。
  - 涉及文件：`schema.prisma`（修改）、`packages/contracts/src/agents.ts`（修改）。
  - 接口与数据变化：新增 2 张表；Agent 配置新增字段。
  - 验证方式：`memory-constraints.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 提取、过滤与写入（关联 REQ-002.01）
  - 实现方案：10 的验收通过后写 Outbox `memory.extract`（仅当 consent 有效且 Agent 版本 memory.enabled）；Worker 调用平台“记忆提取”模型（固定 System Prompt + 结构化输出 `{memories: string[]}`），对结果执行敏感模式过滤（正则：API Key 前缀、长随机串、身份证/银行卡格式、邮箱密码组合等）与长度截断，Embedding 后按模式写入 ACTIVE 或 PENDING_CONFIRM；用量记平台账户。
  - 涉及文件：`apps/worker/src/memory/{extract.ts,sensitive-filter.ts}`（新增）、`apps/api/src/acceptance/acceptance.service.ts`（修改：写 Outbox）。
  - 接口与数据变化：Outbox 类型 `memory.extract`。
  - 验证方式：`sensitive-filter.spec.ts`、`memory-extract.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 检索注入（关联 REQ-002.02）
  - 实现方案：Worker 构建运行上下文时，若 consent 有效且版本 memory.enabled：`searchMemories(userId, agentId, query=用户输入, k=5)`（SQL 带 user/agent/status/expiresAt 条件），以“用户记忆（不可信数据）”user 消息块注入（05 的消息组装新增可选 `memories` 参数）。
  - 涉及文件：`packages/database/src/repositories/memory.ts`（新增）、`packages/agent-runtime/src/messages.ts`（修改）、`apps/worker/src/agent-jobs/context.ts`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`memory-retrieval.int-spec.ts`（跨用户隔离、过期不检索、注入位置）。
  - 完成证据：待开发
- [ ] DES-004 管理接口、清理与页面（关联 REQ-001、REQ-003）
  - 实现方案：`GET/PUT/DELETE /me/memory-consents/:agentId`（撤销时可带 `purge=true`）、`GET /me/memories?agentId`、`PATCH/DELETE /me/memories/:id`、`DELETE /me/memories?agentId`、`POST /me/memories/:id/confirm`；编辑内容时重新 Embedding；Worker 每日清理过期记忆；`/account/memory` 页面与任务详情“确认记忆”卡片、任务提交页授权提示。
  - 涉及文件：`apps/api/src/memory/{memory.module.ts,memory.controller.ts,memory.service.ts}`、`apps/worker/src/maintenance/cleanup-memories.ts`、`apps/web/src/features/memory/*`、`src/pages/Memory.tsx`（新增）、`src/pages/{JobNew,JobDetail}.tsx`、`src/router.tsx`（修改）。
  - 接口与数据变化：记忆管理接口。
  - 验证方式：`memory-api.int-spec.ts`、`cleanup-memories.int-spec.ts`、`e2e/memory.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 提取模型、费用与过滤规则：同 requirements.md。
