# 26 像素风虚拟办公室（P2） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD 与前序目录设计。

- 虚拟办公室：Phaser.js 2D 场景及动画（来源：PRD §7.1、FR-15）；状态由 Run/Node Run 事件驱动；减少动画模式；断线恢复同步（来源：PRD FR-15）。
- 可访问性：状态文字与颜色双重表达（来源：PRD §10）。
- 可复用模块：08 的 SSE 写入工具、Redis 扇出（[08 design](../08-realtime-events-artifacts/design.md)）；07 事件通知频道；15 的 WAITING 状态；11 `AgentHealthService`。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：01 DES-008）。

## 设计项

- [ ] DES-001 办公室状态聚合与推送（关联 REQ-001、REQ-002、REQ-004）
  - 实现方案：`OfficeService.getSnapshot(user)`：查询可见 Agent 集合与其进行中 Run/NodeRun（按 REQ-002 规则计算状态、并发数、最近失败），返回 `{agents:[{agentId, seat, appearanceSeed, status, runCount}], version}`。实时：Worker 写节点事件时额外发布 `office:agent:<agentId>` 通知（只含 agentId）；`GET /api/v1/office/stream`（SSE）订阅当前用户可见 Agent 的频道，收到通知后重新计算该 Agent 状态并推送 `agent.status`；协作事件由 node.started 时检查同一 Run 中上游节点是否在 3 秒内完成生成 `agent.collaboration`；重连时客户端先调 `GET /office/snapshot`。
  - 涉及文件：`apps/api/src/office/{office.module.ts,office.controller.ts,office.service.ts}`、`packages/contracts/src/office.ts`（新增）；`apps/worker/src/persistence/event-emitter.ts`（修改：发布 office 通知）。
  - 接口与数据变化：`GET /office/snapshot`、`GET /office/stream`；Redis 频道 `office:agent:<id>`。
  - 验证方式：`office.int-spec.ts`（状态映射、并发汇总、权限、无交接不产生协作事件）。
  - 完成证据：待开发
- [ ] DES-002 Phaser 场景（关联 REQ-001、REQ-002、REQ-004）
  - 实现方案：`phaser` 按需动态导入（只在 `/office` 加载）；场景：Tiled 地图（原创像素瓦片）、工位坐标表；角色精灵由 `appearanceSeed` 选择调色板与配件组合；状态 → 动画映射表；徽标与文字标签使用 Phaser Text（同时在 DOM 中维护一个可访问的状态列表，供屏幕阅读器与键盘导航）；`ReducedMotion` 开关关闭 tweens 与帧动画；FPS 监测自动降级。
  - 涉及文件：`apps/web/src/features/office/{OfficeGame.ts,scenes/OfficeScene.ts,sprites.ts,status-animations.ts,a11y-list.tsx}`、`apps/web/public/office/*`（原创素材）、`src/pages/Office.tsx`（新增）、`src/router.tsx`（修改）。
  - 接口与数据变化：无。
  - 验证方式：`status-animations.spec.ts`；`e2e/office.spec.ts`（任务运行时角色状态文字变化、减少动画模式 tween 数为 0、断网恢复一致）。
  - 完成证据：待开发
- [ ] DES-003 角色详情（关联 REQ-003）
  - 实现方案：点击角色 → `GET /api/v1/office/agents/:agentId`：返回 Agent 摘要、本人可访问的进行中/最近 5 个任务（标题、节点进度、链接）、本人最近产物元数据、他人任务数量；antd Drawer 展示。
  - 涉及文件：`apps/api/src/office/office.controller.ts`（追加）、`apps/web/src/features/office/AgentDrawer.tsx`（新增）。
  - 接口与数据变化：`GET /office/agents/:agentId`。
  - 验证方式：`office-detail.int-spec.ts`（他人任务只返回数量）。
  - 完成证据：待开发

## 待确认项

1. **PRD 之外的依赖**：Tiled 地图格式（编辑工具，非运行时依赖）。
2. 素材来源：同 requirements.md；素材未就绪前使用纯色几何占位图。
