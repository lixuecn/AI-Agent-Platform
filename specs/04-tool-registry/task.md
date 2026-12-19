# 04 工具注册中心与预置工具 — 任务

前置目录：[01-project-skeleton](../01-project-skeleton/task.md)、[03-credits](../03-credits/task.md)（TASK-003 完成）。

- [ ] TASK-001 工具定义类型、注册中心与 tools 表
  - 关联：REQ-001.01、REQ-001.02；DES-001
  - 前置依赖：[01 TASK-002](../01-project-skeleton/task.md)、[01 TASK-003](../01-project-skeleton/task.md)
  - 验证：`registry.spec.ts`、`sync.int-spec.ts`。
- [ ] TASK-002 工具网关
  - 关联：REQ-002；DES-002
  - 前置依赖：TASK-001；[03 TASK-003](../03-credits/task.md)（预算接口签名）
  - 验证：`gateway.spec.ts`。
- [ ] TASK-003 预置工具
  - 关联：REQ-003；DES-003
  - 子任务：
    - [ ] TASK-003.01 `file.generate`（DES-003.01）
    - [ ] TASK-003.02 图片供应商适配器与 `image.generate`（DES-003.02）
    - [ ] TASK-003.03 `platform.query` 接口与内存实现（DES-003.03）
  - 前置依赖：TASK-001；[01 TASK-006](../01-project-skeleton/task.md)。三个子任务文件不重叠，可并行
  - 验证：`file-generate.spec.ts`、`image-generate.spec.ts`、`platform-query.spec.ts`。
- [ ] TASK-004 `GET /tools` 接口与启动同步
  - 关联：REQ-001.03；DES-004
  - 前置依赖：TASK-001；[02 TASK-004](../02-auth-account/task.md)
  - 验证：`tools.int-spec.ts`。
