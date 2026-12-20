# 09 Agent Gateway 与受控出站 — 设计

## 技术背景

> 项目缺少 `AGENTS.md`；技术背景以 PRD 与现有代码为准。

- 包结构：新增 `packages/agent-gateway`（adapters、transport、credentials 接入）（来源：PRD §7.4）。
- 可复用：04 `packages/tools` 的有界读取（`readBounded`）、`validateImage`（sharp 完整解码）、错误分类思路、取消信号竞速；`packages/contracts` 的 `redactObject`、05 的协议契约（来源：04/29）。
- Node 22：`undici` 内置 fetch，可通过自定义 `Agent({ connect: { lookup } })` 绑定 IP（来源：Node 文档；需在实现时验证 `undici` 版本行为）。
- 测试命令：`pnpm test`（来源：根 `package.json`）。

## 设计项

- [ ] DES-001 SafeHttpClient（关联 REQ-001）
  - 实现方案：`packages/agent-gateway/src/transport/`：`ip-policy.ts`（用 `ipaddr.js` 或手写 CIDR 判定所有禁止网段，含 IPv4 映射 IPv6）、`resolve.ts`（`dns.lookup(host, {all:true})` 全部校验）、`safe-client.ts`（undici `Agent` 自定义 `connect.lookup` 返回已校验 IP，`maxRedirections: 0`，`headersTimeout`/`bodyTimeout`，流式读取限额）；URL 规范化后判定协议、端口、用户信息；开发放行网段由配置注入。
  - 涉及文件：`packages/agent-gateway/{package.json,tsconfig.json,vitest.config.ts,src/transport/*}`（新增）。
  - 接口与数据变化：包导出 `SafeHttpClient`。
  - 验证方式：`ssrf.spec.ts`（requirements.md 列出的全部绕过用例，使用本地桩 DNS 与 HTTP 服务器）。
  - 完成证据：待开发
- [ ] DES-002 统一结果、适配器与错误分类（关联 REQ-002、REQ-003）
  - 实现方案：`src/types.ts`（`InvocationOutcome` 判别联合：succeeded / accepted / status / failed{class, code, retryAfterMs?, mayHaveExecuted}）、`src/adapters/marketplace-http-v1.ts`（execute、queryStatus）、`src/adapters/legacy-messages.ts`、`src/classify.ts`、`src/gateway.ts`（入口：输入 Schema 校验（Ajv 编译缓存）、外发授权断言、`CredentialResolver` 端口、适配器选择、输出 Schema 校验）。
  - 涉及文件：`packages/agent-gateway/src/{types,classify,gateway}.ts`、`src/adapters/*`（新增）。
  - 接口与数据变化：包导出 `AgentGateway`。
  - 验证方式：`gateway.spec.ts`、`classify.spec.ts`、`adapters.int-spec.ts`（对 05 示例服务 mock 模式）。
  - 完成证据：待开发
- [ ] DES-003 接口测试（关联 REQ-004）
  - 实现方案：`AgentTestRecord(id, agentId, draftRevision, mode, passed, items Json, requestSummary, responseSummary, createdAt)`；`apps/api/src/registry/agent-test.service.ts` 复用 05 契约检查函数（迁入 `packages/agent-gateway/src/contract-check.ts`），限频用 01 的 `RateLimiter`；`latestTestPassed(agentId, within)` 端口供 07。页面 `/developer/agents/:id/test`。
  - 涉及文件：`packages/agent-gateway/src/contract-check.ts`、`apps/api/src/registry/agent-test.*`、`apps/web/src/pages/developer/agents/test/*`（新增）、schema 与迁移。
  - 接口与数据变化：`POST /developer/agents/:id/test`；新增 `agent_test_records` 表。
  - 验证方式：`agent-test.int-spec.ts`、`e2e/developer-agent-test.spec.ts`。
  - 完成证据：待开发
- [ ] DES-004 产物隔离下载（关联 REQ-005）
  - 实现方案：`src/artifacts/download.ts`：SafeHttpClient 下载 → `file-type` 检测 → 类型/大小比对 → 图片调用 `@agent-studio/tools` 的 `validateImage` → 返回 Buffer 与元数据。
  - 涉及文件：`packages/agent-gateway/src/artifacts/download.ts`（新增）、`packages/agent-gateway/package.json`（依赖 tools、file-type）。
  - 接口与数据变化：包导出 `downloadArtifact`。
  - 验证方式：`artifact-download.spec.ts`。
  - 完成证据：待开发

## 待确认项

1. 引入 `ipaddr.js`（IP 解析与网段判定，纯 JS）：若不引入则手写判定并加大测试覆盖；假设引入，属于 PRD 之外的依赖需确认。
2. Ajv（JSON Schema 校验）：07 与 09 都需要运行时校验开发者提交的 JSON Schema，假设引入 Ajv（纯 JS），需确认。
3. 见 requirements.md 待确认项。
