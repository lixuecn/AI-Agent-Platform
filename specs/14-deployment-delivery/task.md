# 14 测试上线与部署交付 — 任务

前置目录：P0 全部目录 [01](../01-project-skeleton/task.md)–[13](../13-admin-console/task.md) 完成。

- [ ] TASK-001 生产镜像与 compose 编排
  - 关联：REQ-001.01、REQ-001.02；DES-001
  - 前置依赖：13 完成
  - 验证：`scripts/smoke-compose.sh`（CI 或安装 Docker 后执行）。
- [ ] TASK-002 Nginx 配置
  - 关联：REQ-001.03；DES-002
  - 前置依赖：TASK-001
  - 验证：smoke 中 SSE 延迟与 413 断言。
- [ ] TASK-003 指标与告警规则
  - 关联：REQ-003；DES-004
  - 前置依赖：无（可与 TASK-001 并行）
  - 验证：`metrics.int-spec.ts`、`promtool check rules`。
- [ ] TASK-004 OpenAPI 与协议 schema 导出
  - 关联：REQ-004.01、REQ-004.02；DES-005
  - 前置依赖：无（可并行）
  - 验证：导出脚本成功、一致性检查。
- [ ] TASK-005 安全、并发测试套件
  - 关联：REQ-006.01–REQ-006.03；DES-007
  - 前置依赖：无（可并行）
  - 验证：`pnpm test:security`。
- [ ] TASK-006 CI 流水线
  - 关联：REQ-002、REQ-006.04；DES-003
  - 前置依赖：TASK-001、TASK-004、TASK-005
  - 验证：CI 全绿一次 + 故意失败验证一次。
- [ ] TASK-007 性能基线
  - 关联：REQ-007；DES-007
  - 前置依赖：TASK-003
  - 验证：`pnpm perf` 报告（如实记录未达标项）。
- [ ] TASK-008 运维文档、备份恢复脚本与演练
  - 关联：REQ-004.03、REQ-005；DES-006
  - 前置依赖：TASK-001、TASK-002
  - 验证：演练记录；按 DEPLOY.md 部署成功。
- [ ] TASK-009 演示数据与演示用例
  - 关联：REQ-008；DES-008
  - 前置依赖：TASK-001
  - 验证：`e2e/demo-path.spec.ts`；真实模型演示记录（需密钥）。
