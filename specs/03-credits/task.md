# 03 积分账户与用量计量 — 任务

前置目录：[02-auth-account](../02-auth-account/task.md)（TASK-001、TASK-002、TASK-004 完成）。

- [x] TASK-001 积分与用量数据模型、约束、触发器
  - 关联：REQ-001–REQ-005；DES-001
  - 涉及文件：`packages/database/prisma/schema.prisma`、迁移
  - 前置依赖：[02 TASK-001](../02-auth-account/task.md)
  - 验证：`credits-constraints.int-spec.ts`。
  - 结果：通过（4/4）；另含 backfill 与 CR 外键迁移。
- [x] TASK-002 积分仓储（开户、冻结、结算、释放、调整、冲正）
  - 关联：REQ-001、REQ-002、REQ-003、REQ-005；DES-002
  - 前置依赖：TASK-001
  - 验证：`credits.int-spec.ts`（含并发 20×10 冻结）。
  - 结果：通过（25/25）。
- [x] TASK-003 价格版本与用量仓储
  - 关联：REQ-004；DES-003
  - 前置依赖：TASK-001（可与 TASK-002 并行，文件不重叠）
  - 验证：`pricing.spec.ts`、`usage.int-spec.ts`。
  - 结果：通过（6/6、10/10）。
- [x] TASK-004 对账
  - 关联：REQ-006；DES-004
  - 前置依赖：TASK-002
  - 验证：`reconcile.int-spec.ts`。
  - 结果：通过（3/3）。
- [x] TASK-005 积分 API 与注册开户接入
  - 关联：REQ-001、REQ-007；DES-005
  - 前置依赖：TASK-002、TASK-003；[02 TASK-004](../02-auth-account/task.md)
  - 验证：`credits.int-spec.ts`（api）。
  - 结果：通过（11/11，另 `credits-errors.spec.ts` 5/5）。
- [x] TASK-006 积分账户页面
  - 关联：REQ-007；DES-006
  - 前置依赖：TASK-005
  - 验证：`e2e/credits.spec.ts`。
  - 结果：通过（3/3）。

## 后续变更（2026-12-19，04 重开）

- `createPriceVersion` 改为在价格版本咨询锁（`withPriceVersionLock`，`pg_advisory_xact_lock`）内分配版本号；已在事务内时复用该事务。接口签名不变，03 现有测试全部通过。原因与测试见 [04 重开记录](../04-tool-registry/task.md)。

## 执行记录

- 并行：仓库尚无任何提交，无法创建 worktree，TASK-002 与 TASK-003 由 Claude 顺序开发。
- 最终验证（2026-12-19）：`pnpm typecheck` 11/11、`pnpm lint` 11/11、`pnpm test` 12/12（contracts 6、database 48、agent-runtime 11 + 8 跳过（未配置 S3）、worker 4、web 24、api 119）、`pnpm test:e2e` 15/15。
- 开发库：存量账号 test@example.com、admin@example.com 余额为 0（backfill），已通过管理员调整各加 1000（流水原因“测试账户初始积分”，有审计记录）。

## Codex CR 记录（11 条，全部确认并修复）

1. [P1] 公开头像接口可能随 `Cache-Control: public` 下发续期 Cookie → 加 `@SkipSession()`（02 代码），测试断言无 Set-Cookie。
2. [P1] CLI 提权未作废旧重置令牌 → 同事务标记已用（02 代码），`roles.int-spec.ts` 覆盖。
3. [P1] 前端流水/用量缓存键缺用户 ID → 键带 userId、占位数据仅限同一用户、401 时清空用户数据缓存；`test/credits.spec.ts` 覆盖。
4. [P1] 用量可记到他人冻结 → 校验冻结归属 + `usage_records.hold_id` 外键；`usage.int-spec.ts` 覆盖。
5. [P1] 导入 database 包即查找 `prisma.config.ts` → 改为迁移时惰性查找。
6. [P2] 修改密码与并发重置竞争 → 按校验时的哈希条件更新（02 代码），`auth-hardening.int-spec.ts` 覆盖。
7. [P2] 申请重置的响应耗时泄露邮箱是否注册 → 处理全部移到后台、接口立即 202，关闭时等待后台任务（02 代码），测试覆盖。
8. [P2] 用量幂等键未校验原请求参数 → 参数不一致返回 `IDEMPOTENCY_CONFLICT`。
9. [P2] 调整重试重复写审计 → 仓储返回 `created`，仅新建时写审计。
10. [P2] 并发同键调整可能唯一冲突或误报余额不足 → 先占业务键再变更余额（冲正同样处理）。
11. [P2] 事务内读到的价格进入全局缓存 → 仅根客户端缓存、按客户端隔离。

## 偏差与待确认

- 冲正仅支持 GRANT_SIGNUP / ADMIN_ADJUST；冻结相关错误用管理员调整补偿（避免冻结状态与账户脱节）。
- 管理员调整与对账只提供服务层（`CreditsService.adjust`、`credits.reconcile`），接口与界面见 18。
- requirements.md 待确认项 1–4 仍按假设实现：赠送 1000、上限 100000、平台故障不计费、单条向上取整、示例价格表。
