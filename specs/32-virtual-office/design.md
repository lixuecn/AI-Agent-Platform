# 32 像素虚拟办公室（P2） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 渲染：Phaser.js（来源：PRD §7.1，FR-18 允许 PixiJS）。
- 实时：14 SSE 与快照（来源：14 设计）；状态来源 13/15/21/22（来源：各目录设计）。
- 可访问性：文字与颜色双重表达、键盘操作（来源：PRD §12.3）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 办公室状态接口（关联 REQ-001）
  - 实现方案：`OfficeStateService` 聚合活动 Run/NodeRun/Assignment 为「Agent → 汇总状态」；纯函数 `mapStatus(events)` 共享于前后端（`packages/contracts/src/office.ts`）。
  - 涉及文件：`apps/api/src/office/*`、`packages/contracts/src/office.ts`（新增）。
  - 接口与数据变化：`GET /office/state`。
  - 验证方式：`office-state.int-spec.ts`、`map-status.spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 场景与动画（关联 REQ-002）
  - 实现方案：`features/office`：Phaser 场景懒加载（独立 chunk）、角色状态机、降低动画开关；状态更新来自 SSE store。
  - 涉及文件：`apps/web/src/features/office/*`（新增）、`apps/web/public/office-assets/*`（新增，原创资源）。
  - 接口与数据变化：无。
  - 验证方式：`office-scene.spec.ts`（状态机单测）。
  - 完成证据：待开发
- [ ] DES-003 详情与列表视图（关联 REQ-003）
  - 实现方案：详情侧栏复用任务详情组件；列表替代视图。
  - 涉及文件：`apps/web/src/pages/office/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/office.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
