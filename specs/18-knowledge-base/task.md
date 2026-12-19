# 18 知识库（RAG，P1） — 任务

前置目录：P0 全部完成。

- [ ] TASK-001 安装 pgvector 并建立数据模型
  - 关联：REQ-001、REQ-002；DES-001
  - 前置依赖：本机 `brew install pgvector`（并在测试库启用扩展）
  - 验证：`kb-constraints.int-spec.ts`。
- [ ] TASK-002 Embedding 供应商与文档处理管线
  - 关联：REQ-002；DES-002
  - 前置依赖：TASK-001
  - 验证：`chunk.spec.ts`、`kb-pipeline.int-spec.ts`。
- [ ] TASK-003 检索、权限与知识库接口
  - 关联：REQ-001、REQ-003；DES-003
  - 前置依赖：TASK-001（可与 TASK-002 并行，检索测试依赖 TASK-002 的模拟 Embedding）
  - 验证：`kb-acl.int-spec.ts`、`knowledge-api.int-spec.ts`。
- [ ] TASK-004 Agent 绑定与 knowledge.search 工具
  - 关联：REQ-004；DES-004
  - 前置依赖：TASK-003
  - 验证：`knowledge-tool.int-spec.ts`。
- [ ] TASK-005 知识库页面与 Agent 配置页选择
  - 关联：REQ-005；DES-005
  - 前置依赖：TASK-003、TASK-004
  - 验证：`e2e/knowledge.spec.ts`。
