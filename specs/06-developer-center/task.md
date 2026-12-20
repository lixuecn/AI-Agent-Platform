# 06 开发者身份与开发者中心 — 任务

前置目录：[02-auth-account](../02-auth-account/task.md)（已完成）。

- [x] TASK-001 角色扩展与资源级访问判定
  - 关联：REQ-001；DES-001
  - 前置依赖：[02 TASK-006](../02-auth-account/task.md)
  - 验证：`roles.int-spec.ts`；02 原有测试全部通过。
  - 结果：`roles.int-spec.ts` 7 项（新增多角色 1 项）、`ownership.spec.ts` 5 项（新增 `assertAccessible` 1 项）通过；02 原有测试全部通过。改动：`packages/database/prisma/schema.prisma` 与迁移 `20261220073103_developers`（`Role` 增加 REVIEWER、OPERATOR）、`packages/contracts/src/auth.ts`（角色、中文名、`MANAGEMENT_ROLES`）、`apps/api/src/auth/ownership.ts`（新增 `assertAccessible`）。`RolesGuard` 原本就是“任一角色”判定，没有改动。
  - CR 附带修复：`apps/api/src/cli/create-admin.ts` 的 `--promote-existing` 改为在数据库里原子追加 ADMIN，防止覆盖并发的开发者审核或撤销（02 文件，回归测试 `roles.int-spec.ts` 通过）。
- [x] TASK-002 开发者申请、审核服务与资料接口
  - 关联：REQ-002、REQ-003；DES-002
  - 前置依赖：TASK-001
  - 验证：`developers.int-spec.ts`。
  - 结果：`developers.int-spec.ts` 18 项通过，覆盖：
    - 申请、通过、驳回、重新申请，以及各自的审计；
    - 重复提交、并发提交、并发审核；
    - 审核员不能审核自己的申请；停用用户不能提交；撤销后移除角色；
    - 资料修改；显示名大小写折叠冲突（含 Unicode）；
    - 撤销与修改的并发竞态；跨账号提交 409；
    - 申请版本绑定（旧审核请求、旧表单提交）；
    - AT-02：已获批的开发者之间按 ID 访问返回 404。
  - 改动：`apps/api/src/developers/{developers.service,developers.controller,developers.module}.ts`（新增）、`apps/api/src/app.module.ts`、`packages/contracts/src/developers.ts`（新增）、迁移 `20261220073103_developers` 与 `20261220080000_developer_revision`。
  - 新增接口：
    - `GET/POST/PATCH /api/v1/developers/me`、`GET /api/v1/developers/:id`（本人或审核角色可见，其他人 404）；
    - `GET /api/v1/admin/developer-applications`、`POST /api/v1/admin/developer-applications/:id/review`（REVIEWER 或 ADMIN）；
    - `POST /api/v1/admin/developer-applications/:id/revoke`（仅 ADMIN）。
- [x] TASK-003 开发者中心页面与接入文档页
  - 关联：REQ-004、REQ-005；DES-003
  - 前置依赖：TASK-002；[05 TASK-001](../05-agent-provider-service/task.md)（协议示例常量）
  - 验证：`e2e/developer.spec.ts`、`protocol-examples.spec.ts`。
  - 结果：`apps/web/e2e/developer.spec.ts` 12 项通过，覆盖：
    - 申请 → 审核通过 → 刷新后出现开发者导航与入口；
    - 驳回后重新提交；显示名冲突提示；无权限页；游客阅读文档；
    - 跨标签页切换账号的 4 个场景；双标签页分别修改；
    - 保存期间禁用表单；后台刷新失败时保留草稿。
  - `apps/web/test/protocol-examples.spec.tsx` 2 项通过：页面上每段示例 JSON 都通过对应的严格协议 Schema。
  - 改动：
    - `apps/web/src/pages/developer/DeveloperCenter.tsx`、`apps/web/src/pages/docs/AgentProtocol.tsx`、`apps/web/src/features/developers/api.ts`（新增）；
    - `apps/web/src/router.tsx`、`apps/web/src/styles.css`；
    - `apps/web/test/setup.ts`（补 ResizeObserver）；
    - `apps/web/e2e/helpers.ts`（新增 `resetRegisterLimit`，见下）。
  - E2E 注册数超过“每 IP 每小时 10 次”的限流后，后段用例失败。处理：辅助函数在每次注册前清空**测试 Redis** 中的注册计数，不放宽线上限流。
- [x] TASK-004 全站导航与个人设置入口调整
  - 关联：REQ-006；DES-004
  - 前置依赖：TASK-003
  - 验证：`e2e/shell.spec.ts`、`e2e/auth.spec.ts`、`e2e/developer.spec.ts`。
  - 结果：
    - `apps/web/test/navigation.spec.ts` 3 项通过：导航顺序、按角色显示、旧路径重定向。
    - `shell.spec.ts` 已按新导航遍历，并断言普通用户看不到开发者中心和管理后台；`auth.spec.ts` 的 `/jobs` 标题改为 Jobs 大厅。两者均通过。
  - 改动：
    - `apps/web/src/navigation.ts`：`roles` / `showFor`、`isNavVisible`、`DEVELOPER_LINKS`、`LEGACY_REDIRECTS`；
    - `apps/web/src/features/auth/guards.tsx`：`RequireRole` 接受多个角色；
    - `apps/web/src/layouts/AppLayout.tsx`；
    - `apps/web/src/pages/Profile.tsx`：我的任务、积分流水、开发者中心，非开发者显示“申请成为开发者”；
    - `apps/web/src/pages/Home.tsx`：首页卡片由 V1 的“配置提示词、模型与工具”改为“接入你的 Agent 服务”。

## 验收记录（2026-12-20）

### 自动化测试

- `pnpm typecheck` 12/12、`pnpm lint` 12/12；本目录改动文件的 Prettier 检查通过。
  - 全仓 `prettier --check .` 另有 12 个与本目录无关的旧文件（apps/worker、packages/agent-runtime、eslint 配置、vitest.env 等）报格式问题，本次没有改动它们。
- `pnpm test` 全部通过：api 145（本目录新增 20）、web 29（新增 5）、contracts 27、database 61、tools 136、worker 4、agent-runtime 11（另有 8 项跳过）。
- `pnpm test:e2e` 27/27（新增 `developer.spec.ts` 12 项）。
- 有两个并发 / 竞态用例在临时还原修复后确认会失败：撤销与修改的竞态（集成测试）、换号时旧响应延迟返回（E2E）。说明这两个用例确实能发现对应问题。

### Codex CR 与回归

- **首轮 CR**：6 项，全部成立并修复：
  1. 旧审核请求可以批准重新提交的申请 → 新增 `revision`，审核必须带版本并参与条件更新。
  2. 撤销与修改资料竞态 → 事务内按 `status=APPROVED` 条件更新，影响 0 行返回 403。
  3. 跨标签页切换账号后修改资料误写到新账号 → PATCH 必须携带 `profileId`。
  4. `create-admin` 提权覆盖并发的角色变更 → 原子 `array_append`。
  5. 显示名小写的 CHECK 约束依赖数据库语言环境 → 删除约束，唯一键只由应用生成。
  6. AT-02 测试覆盖不足 → 改为两个已获批的开发者。
- **回归第 1 轮**：4 项，全部成立并修复：
  - 首次申请也可能跨账号误写 → `expectedUserId`。
  - 同角色换号后页头与资料不一致 → 同时比较用户 ID 与角色，不一致时重新读取。
  - 后台刷新后旧值覆盖其他标签页的修改 → 只提交编辑过的字段，刷新时保留编辑中的值。
  - 希腊词尾 sigma 绕过唯一性 → 大小写折叠。
- **回归第 2 轮**（最后一轮）：5 项，全部成立并修复：
  - 换号时旧账号在途请求的响应 → 缓存按会话用户 ID 隔离，回到页面时重新校验会话。
  - 重新申请未校验版本 → `expectedRevision`。
  - 大写 ẞ 绕过唯一性 → ß 折叠为 ss。
  - 保存期间的输入被清空 → 保存期间禁用表单。
  - 后台刷新失败卸载表单 → 只在首次加载失败时显示错误页。
- 回归已达 2 轮上限。第 2 轮的修复只由 Claude 的测试验证（集成测试 18 项、E2E 27 项），没有第 3 轮 Codex 复核。

### 已知限制与取舍

- 审核界面在 [18](../18-admin-console/task.md)。本目录只提供审核接口；E2E 用独立的请求上下文以审核员身份调用接口完成审核。
- 显示名唯一键用“NFC + 转大写再转小写 + ß→ss + ς→σ”近似 Unicode 完全大小写折叠。JS 没有内置的 case folding，少数罕见字符（如带点的土耳其字母）可能与标准折叠不同。目前没有存量数据，不需要回填；以后修改折叠规则时，需要先检查重算后的键是否冲突。
- 跨标签页切换账号由前后端共同防护：后端核对 `expectedUserId`、`profileId`、`expectedRevision`；前端缓存按用户隔离，回到页面时重新校验会话。其他页面（如 02 的修改昵称）没有这层防护，属于 02 的通用问题，本目录不处理。

