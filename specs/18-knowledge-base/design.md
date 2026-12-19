# 18 知识库（RAG，P1） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 向量检索 pgvector（P1）；表 knowledge_bases / documents / chunks（owner_id、acl、status、embedding）（来源：PRD §7.1、§8）。
- 检索执行租户及文档 ACL 校验；文档文本不当作系统指令；删除同步清理索引（来源：PRD FR-12）。
- 可复用模块：04 `ToolRegistry`/`ToolGateway`（新增 `knowledge.search`）；05 运行时（按版本快照组装工具集合）；06 Agent 草稿/版本 schema；07 Outbox/Worker 模式、附件上传校验；03 用量计量（Embedding 计费）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 数据模型与 pgvector（关联 REQ-001、REQ-002）
  - 实现方案：迁移 `CREATE EXTENSION IF NOT EXISTS vector`。`KnowledgeBase`：id、ownerId、name、description、activeIndexVersion Int、indexingVersion Int?、embeddingModel、createdAt。`KbDocument`：id、kbId、ownerId、filename、mimeType、size、sha256、storageKey、status、errorMessage?、chunkCount、processedChunks、attempts、createdAt。`KbChunk`：id、kbId、documentId、indexVersion、seq、content、tokenCount、embedding `Unsupported("vector(<EMBEDDING_DIMENSIONS>)")`；HNSW 索引（`vector_cosine_ops`）与 (kbId, indexVersion) 索引。`AgentKnowledgeGrant`（agentVersionId、kbId）。
  - 涉及文件：`packages/database/prisma/schema.prisma`（修改）、迁移（手写 vector 列与索引 SQL）。
  - 接口与数据变化：新增 4 张表；依赖 pgvector 扩展。
  - 验证方式：`kb-constraints.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 文档处理管线（关联 REQ-002）
  - 实现方案：Worker 新队列 `knowledge-jobs`（经 Outbox 投递）：`parse`（`pdf-parse` 提取文本，空文本 → FAILED“无文本层”；Markdown/TXT 直接读取，UTF-8 校验）→ `chunk`（按段落累积，`js-tiktoken` 估算 Token，800/100 重叠）→ `embed`（`EmbeddingProvider`：`OpenAICompatibleEmbedding`（批量 64）/`MockEmbedding`（哈希生成确定性向量），用量写 usage_records（kind=EMBEDDING，计入开发者账户，价格版本新增 embeddings 单价））→ 批量插入分块（`indexVersion = activeIndexVersion` 或重建时的 `indexingVersion`）。重建：`indexingVersion = active+1`，逐文档重新处理，全部完成后事务内 `activeIndexVersion = indexingVersion` 并删除旧版本分块。删除文档：事务删除分块与文档，提交后删除对象。
  - 涉及文件：`apps/worker/src/knowledge-jobs/{processor.ts,parse.ts,chunk.ts,embed.ts,reindex.ts}`、`packages/agent-runtime/src/embeddings/{provider.ts,openai-compatible.ts,mock.ts}`（新增）、`packages/contracts/src/pricing.ts`（修改）。
  - 接口与数据变化：队列 `knowledge-jobs`；用量 kind 新增 EMBEDDING。
  - 验证方式：`chunk.spec.ts`、`kb-pipeline.int-spec.ts`（READY、损坏 PDF FAILED、重试、删除、重建不中断）。
  - 完成证据：待开发
- [ ] DES-003 检索与权限（关联 REQ-003、REQ-004.02）
  - 实现方案：`searchChunks(prisma, {kbIds, ownerId, query, topK})`：先 Embedding 查询文本，SQL `SELECT ... FROM kb_chunks c JOIN knowledge_bases k ON k.id=c.kb_id JOIN kb_documents d ON d.id=c.document_id WHERE c.kb_id = ANY($1) AND k.owner_id = $2 AND c.index_version = k.active_index_version AND d.status='READY' ORDER BY c.embedding <=> $3 LIMIT $4`。检索测试接口以当前用户为 ownerId；运行时以 Agent owner 为 ownerId、kbIds 取版本授权。
  - 涉及文件：`packages/database/src/repositories/knowledge.ts`（新增）、`apps/api/src/knowledge/{knowledge.module.ts,knowledge.controller.ts,knowledge.service.ts}`（新增）。
  - 接口与数据变化：`GET/POST /knowledge-bases`、`GET/PATCH/DELETE /knowledge-bases/:id`、`POST /knowledge-bases/:id/documents`、`DELETE /knowledge-bases/:id/documents/:docId`、`POST /knowledge-bases/:id/documents/:docId/retry`、`POST /knowledge-bases/:id/reindex`、`POST /knowledge-bases/:id/search`。
  - 验证方式：`kb-acl.int-spec.ts`（跨用户相同查询无结果）、`knowledge-api.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 Agent 绑定与 `knowledge.search` 工具（关联 REQ-004）
  - 实现方案：06 的 Agent schema 增加 `knowledgeBaseIds`（≤ 3），动态校验 owner 一致；发布时写 `AgentKnowledgeGrant`。04 注册 `knowledge.search` 工具（不在 `GET /tools` 中供手动选择，由运行时在版本有知识库授权时自动加入授权集合）；工具实现调用注入的 `KnowledgeSearchPort`，结果格式 `[{source: "<文档名>#<seq>", content}]`，`tool.completed` 事件摘要只含来源列表。
  - 涉及文件：`packages/contracts/src/agents.ts`、`apps/api/src/agents/agent-config.validator.ts`、`apps/api/src/agents/agents.service.ts`（修改）、`packages/tools/src/builtin/knowledge-search.ts`（新增）、`apps/worker/src/agent-jobs/context.ts`（修改）。
  - 接口与数据变化：Agent 配置新增字段；新增内部工具。
  - 验证方式：`knowledge-tool.int-spec.ts`（引用来源事件、注入文本不能越权调用工具、他人知识库不可绑定）。
  - 完成证据：待开发
- [ ] DES-005 页面（关联 REQ-005）
  - 实现方案：`/knowledge` 列表与详情（文档 Table，PROCESSING 时每 5 秒轮询；上传 `Upload.Dragger`；检索测试面板）；Agent 配置页知识库多选。
  - 涉及文件：`apps/web/src/features/knowledge/*`、`src/pages/{Knowledge,KnowledgeDetail}.tsx`（新增）、`src/features/agents/*`、`src/router.tsx`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/knowledge.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. **PRD 之外的依赖**：pgvector 扩展（PRD 指定）、pdf-parse（PDF 文本提取）、js-tiktoken（Token 估算）。
2. Embedding 费用计入知识库所有者账户（假设）。
3. 其余同 requirements.md。
