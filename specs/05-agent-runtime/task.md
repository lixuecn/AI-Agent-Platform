# 05 Agent Runtime — 任务

前置目录：[03-credits](../03-credits/task.md)（TASK-003）、[04-tool-registry](../04-tool-registry/task.md)（TASK-002）。

- [ ] TASK-001 运行配置 schema 与校验
  - 关联：REQ-001；DES-001
  - 前置依赖：[01 TASK-002](../01-project-skeleton/task.md)
  - 验证：`agent-config.spec.ts`。
- [ ] TASK-002 错误分类与事件类型
  - 关联：REQ-005、REQ-006；DES-004、DES-005
  - 前置依赖：TASK-001（可与 TASK-003 并行）
  - 验证：`errors.spec.ts`、`delta-buffer.spec.ts`、`sanitize.spec.ts`。
- [ ] TASK-003 模型目录与适配器
  - 关联：REQ-002.01、REQ-002.03、REQ-002.04；DES-002.01–DES-002.03
  - 前置依赖：TASK-001；[03 TASK-003](../03-credits/task.md)（价格版本）
  - 验证：`catalog.spec.ts`、`openai-compatible.int-spec.ts`；`real-model.int-spec.ts`（需密钥，未配置时报告中注明未验证）。
- [ ] TASK-004 Agent Factory 与执行循环
  - 关联：REQ-003、REQ-004；DES-003
  - 前置依赖：TASK-002、TASK-003；[04 TASK-002](../04-tool-registry/task.md)
  - 验证：`executor.spec.ts`。
- [ ] TASK-005 `GET /models` 接口
  - 关联：REQ-002.02；DES-002.04
  - 前置依赖：TASK-003；[02 TASK-004](../02-auth-account/task.md)
  - 验证：`models.int-spec.ts`。
