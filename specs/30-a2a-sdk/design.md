# 30 A2A 协议适配与开发者 SDK（P2） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 网关与适配器接口：09 `packages/agent-gateway`（来源：09 设计）。
- 协议契约与契约测试：05 `packages/contracts/src/agent-protocol.ts`、`pnpm provider:contract`（来源：05 设计）。
- 注册与凭据：07、08（来源：各目录设计）。
- 测试命令：`pnpm test`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 A2A 适配器（关联 REQ-001）
  - 实现方案：`packages/agent-gateway/src/adapters/a2a.ts` 实现适配器接口；Agent Card 拉取与能力映射在 07 注册校验中调用。
  - 涉及文件：`packages/agent-gateway/src/adapters/a2a.ts`（新增）、07 注册校验（修改）。
  - 接口与数据变化：`protocol` 枚举增加 `a2a`。
  - 验证方式：`a2a-adapter.spec.ts`（桩服务）。
  - 完成证据：待开发
- [ ] DES-002 Provider SDK（关联 REQ-002）
  - 实现方案：`packages/provider-sdk`（新增）：验签、幂等、响应辅助、Webhook 签名、CLI。
  - 涉及文件：`packages/provider-sdk/*`（新增）、`agent-provider-service/` 示例改用 SDK（可选）。
  - 接口与数据变化：无平台接口变化。
  - 验证方式：SDK 单测 + 示例服务契约测试。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
