# 22 手动邀请与开发者接单（P1） — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) §4.4（Assignment：PROPOSED → ACCEPTED → DISPATCHED；DECLINED、EXPIRED、CANCELLED；P1 人工邀请）、FR-07（P1 手动邀请非自动接单 Agent、接受/拒绝及超时替换；拒绝不消耗积分；不做竞价抢单与公开任务泄露）、§11.1（/assignments/:id/accept|decline）、§15（主动接单 P1）。

## 目标

支持开发者把 Agent 设为“手动接单”：任务确认后向开发者发出邀请，开发者在期限内接受或拒绝；拒绝或超时可替换为其他兼容服务（需在用户确认范围内）；拒绝不消耗用户积分。

## 用户

Agent 开发者（接受/拒绝）、任务发布者（邀请与替换确认）、调度系统。

## 范围

- Agent 配置 `autoAccept=false`（30 字段，P1 开放）。
- Assignment 邀请：PROPOSED 状态、通知开发者、接受期限、接受 → ACCEPTED → 派发；拒绝 DECLINED；超时 EXPIRED。
- 开发者邀请列表与处理（只展示完成判断所需的脱敏任务摘要，经用户外发授权）。
- 替换：复用 21 的切换范围规则（范围内自动替换，超范围需用户确认）。

## 非目标

- 竞价抢单、公开任务大厅（PRD FR-07 明确 P0 不做；公开大厅另行评估）。

## 需求

### REQ-001 邀请

- 业务规则：受理时若节点的 Agent 为手动接单，Assignment 为 PROPOSED，冻结照常；向开发者发送站内通知（邮件可选）；接受期限默认 30 分钟（Agent 可配置 5–1440 分钟）。
- 验收条件：手动接单 Agent 的任务受理后 Assignment 为 PROPOSED，未派发调用。

### REQ-002 接受与拒绝

- 业务规则：`POST /api/v1/assignments/:id/accept|decline {reason?}`（该 Agent 的开发者）：接受 → ACCEPTED → 编排器派发；拒绝 → DECLINED（原因可选），不消耗用户积分；超时 → EXPIRED；重复操作幂等；已取消的 Run 的邀请操作返回 409。
- 验收条件：接受后开始调用；拒绝后用户积分未变化；超时自动 EXPIRED。

### REQ-003 替换

- 业务规则：DECLINED/EXPIRED 后按 21 REQ-002 的范围规则替换或请求用户确认；无候选时节点失败并按 FR-14 释放费用。
- 验收条件：拒绝后在范围内自动替换为兼容服务；无候选时节点失败且费用释放。

### REQ-004 开发者邀请页面

- 业务规则：`/developer/assignments` 列表（任务标题脱敏摘要、能力、报价、期限、数据说明），接受/拒绝按钮；不展示用户身份与未授权的附件。
- 验收条件：E2E：开发者接受邀请后任务进入运行；他人 Agent 的邀请不可见。

## 待确认项

1. 接受期限默认值与范围为假设值。
2. 邀请中可展示的任务摘要字段需与用户外发授权一致（假设仅展示用户确认发送给该服务的字段摘要）。
