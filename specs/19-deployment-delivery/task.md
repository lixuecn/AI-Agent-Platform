# 19 MVP 验收上线与部署交付 — 任务

前置目录：全部 P0 目录（01–04、07–13、28–34）完成后执行；TASK-001、TASK-003 可提前搭建。

- [ ] TASK-001 镜像与编排、Nginx
  - 关联：REQ-001；DES-001
  - 前置依赖：[01 TASK-008](../01-project-skeleton/task.md)；[05 TASK-005](../05-agent-provider-service/task.md)
  - 验证：镜像构建与 compose 启动记录、SSE/上传测试。
- [ ] TASK-002 出站网络策略
  - 关联：REQ-002；DES-002
  - 前置依赖：TASK-001；[09 TASK-001](../09-agent-gateway/task.md)
  - 验证：metadata 访问验证记录、生产开关启动检查。
- [ ] TASK-003 CI 流水线
  - 关联：REQ-003；DES-003
  - 前置依赖：TASK-001（镜像构建步骤）；其余步骤可提前
  - 验证：CI 运行记录。
- [ ] TASK-004 可观测性与告警规则
  - 关联：REQ-004；DES-004
  - 前置依赖：[13 TASK-008](../13-job-dispatch/task.md)、[14 TASK-001](../14-realtime-artifacts/task.md)
  - 验证：`metrics.int-spec.ts`、`promtool` 记录。
- [ ] TASK-005 OpenAPI、协议与运维文档
  - 关联：REQ-005；DES-005
  - 前置依赖：全部 P0 接口完成
  - 验证：导出一致性检查、按文档部署记录。
- [ ] TASK-006 备份与恢复演练
  - 关联：REQ-006；DES-006
  - 前置依赖：TASK-001
  - 验证：演练记录。
- [ ] TASK-007 安全、可靠性与性能测试
  - 关联：REQ-007、REQ-008；DES-007
  - 前置依赖：全部 P0 功能完成
  - 验证：测试与压测报告。
- [ ] TASK-008 演示脚本与 P0 验收追踪
  - 关联：REQ-009；DES-008
  - 前置依赖：TASK-007
  - 验证：`demo-v2.spec.ts` 通过、追踪矩阵。
