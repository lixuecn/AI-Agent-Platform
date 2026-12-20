# 08 服务归属验证与凭据管理 — 任务

前置目录：[07-agent-registry](../07-agent-registry/task.md)（TASK-001）。

- [ ] TASK-001 凭据信封加密、存储、撤销与网关解密接口
  - 关联：REQ-002、REQ-003、REQ-004；DES-002
  - 前置依赖：[07 TASK-001](../07-agent-registry/task.md)
  - 验证：`credentials.int-spec.ts`。
- [ ] TASK-002 域名归属验证
  - 关联：REQ-001；DES-001
  - 前置依赖：[07 TASK-001](../07-agent-registry/task.md)；HTTP 方式依赖 [09 TASK-001](../09-agent-gateway/task.md)（DNS 方式可先完成）
  - 验证：`verification.int-spec.ts`。
- [ ] TASK-003 服务配置页的验证与凭据分区
  - 关联：REQ-005；DES-003
  - 前置依赖：TASK-001、TASK-002；[07 TASK-005](../07-agent-registry/task.md)
  - 验证：`e2e/developer-verify.spec.ts`。
