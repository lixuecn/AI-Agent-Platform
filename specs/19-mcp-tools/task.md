# 19 MCP 接入与高风险工具（P1） — 任务

前置目录：P0 全部完成；[15 TASK-004](../15-workflow-editor/task.md)（暂停/恢复机制，依赖状态机扩展确认）。

- [ ] TASK-001 数据模型
  - 关联：REQ-001、REQ-002；DES-001
  - 前置依赖：[04 TASK-001](../04-tool-registry/task.md)
  - 验证：`mcp-constraints.int-spec.ts`。
- [ ] TASK-002 SSRF 安全请求与 MCP 客户端
  - 关联：REQ-001；DES-002
  - 前置依赖：无（可与 TASK-001 并行）
  - 验证：`safe-fetch.spec.ts`、`mcp-client.int-spec.ts`。
- [ ] TASK-003 管理接口、动态注册与授权校验
  - 关联：REQ-001、REQ-002；DES-003
  - 前置依赖：TASK-001、TASK-002
  - 验证：`admin-mcp.int-spec.ts`、`tool-grants.int-spec.ts`。
- [ ] TASK-004 代码沙箱工具
  - 关联：REQ-004；DES-005
  - 前置依赖：TASK-001（可与 TASK-003 并行）
  - 验证：`code-run.int-spec.ts`。
- [ ] TASK-005 高风险工具人工确认
  - 关联：REQ-003；DES-004
  - 前置依赖：TASK-003；[15 TASK-004](../15-workflow-editor/task.md)
  - 验证：`tool-approval.int-spec.ts`、`e2e/tool-approval.spec.ts`。
- [ ] TASK-006 工具页面与管理端页面
  - 关联：REQ-005；DES-006
  - 前置依赖：TASK-003
  - 验证：`e2e/mcp-tools.spec.ts`。
