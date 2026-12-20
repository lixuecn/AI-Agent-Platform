# 28 平台托管 Agent：Runtime、模型网关与管理（P2） — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景来自 PRD、现有代码与前序目录设计。

- 代码位置：`packages/agent-runtime`（现有包，目前仅含 01 的存储实现 `src/storage/`）（来源：现有代码）。
- 工具网关：`packages/tools`（注册中心、网关、幂等与结算钩子、预置工具）（来源：04 实现）。
- 用量与价格版本：03 `price_versions`、`usage_records` 与积分仓储（来源：03 实现）。
- 凭据加密：08 `CredentialsCrypto`（来源：08 设计）。
- 网关适配器接口：09 `packages/agent-gateway`（来源：09 设计）。
- 测试命令：`pnpm test`（来源：根 `package.json`）。
- 注册表、版本冻结触发器、状态机、审核：07（来源：07 设计）。
- Runtime 与模型配置：28（来源：28 设计）。
- 工具注册中心：`packages/tools`（来源：04 实现）。
- 前端：React + Ant Design + React Hook Form + Zod（来源：`apps/web/package.json`）。
- 测试命令：`pnpm test`、`pnpm test:e2e`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 Model Gateway（关联 REQ-001）
  - 实现方案：`packages/agent-runtime/src/models/`：`ModelProvider` 接口、`OpenAICompatibleProvider`（fetch 实现，不引入 SDK）、`MockProvider`；`ModelGateway` 负责限流（Redis 令牌桶）、重试、用量回调。
  - 涉及文件：`packages/agent-runtime/src/models/*`（新增）。
  - 接口与数据变化：`model_providers`、`models` 配置表（含价格版本引用）。
  - 验证方式：`model-gateway.spec.ts`。
  - 完成证据：待开发
- [ ] DES-002 模型凭据（关联 REQ-002）
  - 实现方案：`ModelCredential(ownerId, provider, ciphertext..., maskedHint)`；`POST /developer/model-credentials`；Runtime 通过 `resolveModelCredential(versionId)` 获取。
  - 涉及文件：`apps/api/src/developer/model-credentials.*`（新增）、schema。
  - 接口与数据变化：新增表与接口。
  - 验证方式：`model-credentials.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-003 Runtime 执行循环（关联 REQ-003）
  - 实现方案：`packages/agent-runtime/src/executor.ts`：`execute(config, input, ctx)`，循环 + 限制 + AbortSignal；工具调用经 `packages/tools` 网关（权限按版本工具授权）；输出 Schema 校验复用 contracts。网关依赖的持久化实现在本项交付（来源：04 task.md 重开记录）：`ToolIdempotencyStore`（claim / renew / complete / release / saveCheckpoint / loadCheckpoint，检查点跨进程有效、完成时清除）、`ToolCallRecorder.settlement`（billing_failed / store_and_billing_failed 以同一 usageKey 重试记账，side_effect_failed 记录平台成本供对账、不向用户计费）。运行时只自动重试 `retryable` 工具错误。
  - 涉及文件：`packages/agent-runtime/src/{executor,limits,prompt}.ts`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`executor.spec.ts`（限制、取消、注入、非法输出）。
  - 完成证据：待开发
- [ ] DES-004 internal 适配器与用量（关联 REQ-004）
  - 实现方案：`packages/agent-gateway/src/adapters/internal.ts` 调用 Runtime；用量写 03 `usage_records`（归属所有者），按假设从所有者积分扣除。
  - 涉及文件：`packages/agent-gateway/src/adapters/internal.ts`（新增）、`apps/worker/src/execution/*`（修改）。
  - 接口与数据变化：`protocol` 枚举增加 `internal`。
  - 验证方式：`internal-adapter.int-spec.ts`（混合工作流）。
  - 完成证据：待开发
- [ ] DES-005 internal 类型与运行配置（关联 REQ-005、REQ-007）
  - 实现方案：`agents.type` 增加 INTERNAL；`agent_versions.runtime_config`（JSONB，冻结）；`packages/contracts/src/internal-agent.ts` 定义配置 Schema；07 状态机对 INTERNAL 跳过 VERIFYING；审核详情返回配置。
  - 涉及文件：schema、`packages/contracts/src/internal-agent.ts`（新增）、`apps/api/src/registry/*`（修改）。
  - 接口与数据变化：`POST/PATCH /developer/agents` 接受 internal 配置。
  - 验证方式：`internal-agent.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-006 测试运行（关联 REQ-006）
  - 实现方案：直接调用 28 Runtime（不经队列），限流 Redis。
  - 涉及文件：`apps/api/src/developer/internal-test.ts`（新增）。
  - 接口与数据变化：`POST /developer/agents/:id/test`（internal 分支）。
  - 验证方式：`internal-test.int-spec.ts`。
  - 完成证据：待开发
- [ ] DES-007 页面（关联 REQ-008）
  - 实现方案：注册向导增加类型选择；internal 配置表单与测试面板。
  - 涉及文件：`apps/web/src/pages/developer/agents/*`（修改）、`apps/web/src/features/internal-agent/*`（新增）。
  - 接口与数据变化：无。
  - 验证方式：`e2e/internal-agent.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 见 requirements.md 待确认项。
