# 19 MVP 验收上线与部署交付 — 需求

来源：[PRD](../../docs/AI-Agent-Marketplace-PRD.md) §7.1（Docker Compose + 反向代理、受控出站、可观测性）、§9.3（provider 部署）、§12（安全威胁与控制、SSRF 验收、性能与稳定性目标、可观测性与告警）、§13.1 M5、§13.3（交付物）、§14（AT-01–AT-31 P0 验收追踪）、§14.1（MVP 演示脚本）。

## 目标

P0 系统在干净环境按文档启动并通过健康检查、监控与主要自动化测试；完成安全、并发、幂等与恢复验证；交付部署与运维文档、协议与 OpenAPI 文档、演示脚本（PRD §14.1）与验收追踪结果。

## 用户

运维与部署人员、测试人员、评审与演示人员、外部开发者（provider 部署）。

## 范围

- 生产镜像：api、worker、web+Nginx、agent-provider-service；编排（Compose、迁移、健康检查）。
- Nginx 反向代理（同域、SSE、上传、安全头）与出站网络策略（Worker/API 的出站经受控出口）。
- CI：安装、lint、typecheck、单元/集成/契约/E2E、镜像构建、依赖扫描。
- 可观测性：指标、日志串联（requestId、jobId、runId、nodeId、invocationId）、告警规则。
- OpenAPI、外部接入协议、JSON Schema、SSE 事件契约文档导出。
- 安全测试矩阵、并发/幂等/恢复测试、性能基线。
- 部署说明、运维手册、备份恢复与演练；演示脚本与 P0 验收追踪。

## 非目标

- Kubernetes、多区域高可用、自动扩缩容；真实支付与正式合规（PRD §12.2）。

## 需求

### REQ-001 镜像与编排

- REQ-001.01 镜像：api、worker 多阶段构建（非 root、只含生产依赖，含 sharp 对应平台二进制）；web 静态文件打入 Nginx 镜像；provider 使用 05 的 Dockerfile。
- REQ-001.02 编排：`infra/docker-compose.prod.yml` 含 nginx、api、worker、migrate（迁移 + 种子 + 工具/能力同步）、postgres、redis（持久化、noeviction）；provider 作为独立 compose 文件或独立主机部署（不与平台共享凭据与网络命名空间）；健康检查；密钥经环境变量文件注入，仓库只有 `.env.example`。
- REQ-001.03 Nginx：静态缓存策略、SPA 回退、`/api/` 代理、SSE 关闭缓冲且读超时 ≥ 1 小时、上传上限 12 MB、安全头（HSTS、nosniff、Referrer-Policy、frame-ancestors 'none'）；队列管理界面不暴露公网。
- 验收条件：干净机器按文档命令启动后 `GET /api/v1/health` 200；通过 Nginx 的 SSE 无缓冲延迟；13 MB 上传 413（AT-31）。

### REQ-002 出站网络策略

- 业务规则：生产部署中 api/worker 的出站流量只允许经 09 的 SafeHttpClient 访问公网 443（及审核端口），网络层阻断私网、metadata 与平台内部服务以外的地址（如 Docker 网络策略、iptables 或出口代理示例配置）；provider 与平台位于不同网络；测试/开发放行开关在生产配置中禁用并有启动检查。
- 验收条件：生产配置下启用开发放行开关时 api 启动失败；从 worker 容器访问 metadata 地址被网络层拒绝（记录验证命令与结果）。

### REQ-003 CI 流水线

- 业务规则：推送与合并请求执行：冻结锁文件安装 → lint → typecheck → 单元与集成测试（PostgreSQL/Redis 服务容器）→ provider 契约测试（05 mock 模式）→ E2E（Playwright）→ 镜像构建 → `pnpm audit --prod`（高危阻断，忽略清单需理由）；测试报告保存为产物。
- 验收条件：CI 完整运行通过；人为失败测试使流水线失败。

### REQ-004 可观测性与告警

- REQ-004.01 指标（内网）：HTTP 请求数与延迟 P95、队列深度与最老等待、活动租约数、健康成功率、Invocation 错误率与未知结果率、Outbox 积压、SSE 连接与断开、产物拒绝数、积分对账差异数（PRD §12.4）。
- REQ-004.02 日志串联：所有日志带 requestId，执行链路带 jobId、runId、nodeId、invocationId；日志脱敏（凭据、附件内容）。
- REQ-004.03 告警规则：账务不一致、凭据鉴权失败激增、未知结果比例过高、服务失联、队列积压、Outbox FAILED；规则文件通过 `promtool check rules`。
- 验收条件：执行一个任务后对应指标增长；用一个 invocationId 检索到受理、派发、调用、轮询、入库全部日志。

### REQ-005 文档与协议

- REQ-005.01 OpenAPI 3.1：开发环境 `/api/v1/docs`，构建导出 JSON，CI 检查与代码一致。
- REQ-005.02 协议文档：外部接入协议（05 的 JSON Schema 与示例）、SSE 事件契约、工作流 JSON Schema 导出。
- REQ-005.03 运维文档：部署（平台与 provider）、升级回滚、环境变量、常见故障（队列积压、未知结果激增、服务离线、对账差异、凭据泄露应急：撤销与轮换）、备份恢复；上线检查清单（含：首次上线时停止旧版本写入后再执行迁移，迁移后校验没有未经开发者申请审核的 DEVELOPER 角色；应用以只授予所需 DML 权限的数据库角色运行，不授予 TRUNCATE 与表属主权限，否则 13/14 的事件追加式触发器可被 TRUNCATE 绕过）。
- 验收条件：按文档在干净环境完成平台与 provider 部署，文档命令可执行。

### REQ-006 备份与恢复

- 业务规则：PostgreSQL 每日逻辑备份（保留 7 份）、Redis AOF、对象存储备份说明；恢复脚本与演练步骤。
- 验收条件：完成一次恢复演练（备份 → 空库恢复 → 对账无差异 → 健康通过）并记录结果（PRD §12.3）。

### REQ-007 安全与可靠性测试

- REQ-007.01 越权矩阵：所有按 ID 访问的用户与开发者接口，跨用户访问返回 404/403（AT-02）。
- REQ-007.02 SSRF/凭据/内容攻击：覆盖 localhost、IPv4/IPv6 私有与保留地址、编码与别名绕过、重定向、DNS 变化、云 metadata、非 http 协议、产物 URL 与附件绕过；密钥未出现在日志、浏览器、队列载荷与响应（AT-28）。
- REQ-007.03 幂等与恢复：重复提交、重复投递、Worker 崩溃、超时状态不明、异步 202 轮询恢复、多 Worker 并发租约，均无重复结算与超并发（AT-11、AT-14–AT-18、AT-24、AT-25）。
- REQ-007.04 数据外发授权：未确认附件不发送、换服务需重新确认（AT-29）。
- 验收条件：以上测试全部通过并记录。

### REQ-008 性能基线

- 业务规则：约定环境（单机 compose，05 mock 服务）：主要接口 P95 ≤ 500 ms（不含外部调用）、异步受理 P95 ≤ 1 s、事件推送 P95 ≤ 2 s、50 并发在线用户与 10 个逻辑并发 Run 稳定（PRD §12.3）。
- 验收条件：压测脚本可重复执行，报告记录实测值；未达标项如实列出原因。

### REQ-009 演示与 P0 验收追踪

- 业务规则：演示种子（开发者 A、用户 B、管理员、积分）；按 PRD §14.1 演示脚本编写 Playwright 用例（provider mock 模式）：开发者部署三个 Agent → 验证域名与凭据 → 注册并审核发布 → 用户浏览市场 → 发布图片任务并确认外发与预算 → 冻结与异步派发 → SSE 观察 → 产物与验收 → 积分与奖励 → 文案→图片模板 → 模拟不可用、未知结果、重复事件与断网 → 管理端查看健康与审计；P0 验收追踪矩阵（AT-01–AT-31 → 测试文件与结果）。配置真实模型 Key 后人工执行文本与图片真实调用并记录（AT-04）。
- 验收条件：演示用例通过；追踪矩阵每项有测试或人工记录，未完成项如实标注。

## 待确认项

1. CI 平台假设 GitHub Actions；运维文档放 `infra/docs/`（本工作流不修改 `docs/`）。
2. 出站策略的网络层实现方式（Docker 网络 + 出口代理）待部署环境确认。
3. 监控：Prometheus 指标 + 规则示例；Tracing 仅 ID 串联，OpenTelemetry 待确认。
4. 恶意软件扫描引擎（ClamAV）作为可选部署项。
