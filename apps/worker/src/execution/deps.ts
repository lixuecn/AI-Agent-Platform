import type { AgentGateway, GatewayTarget, SafeHttpClient } from '@agent-studio/agent-gateway';
import { agentTimeoutSeconds, type StorageDriver } from '@agent-studio/contracts';
import type { credentials, PrismaClient } from '@agent-studio/database';
import type { Logger } from 'pino';
import { recordCredentialRejection } from '../infra/counters.js';

/** 执行模块依赖（13 DES-005/006/007）。 */
export interface ExecDeps {
  db: PrismaClient;
  gateway: AgentGateway;
  /** 09 受控出站客户端：14 产物隔离下载（与网关共用同一策略） */
  client: SafeHttpClient;
  storage: StorageDriver;
  logger: Logger;
  /** 附件签名密钥（由凭据主密钥派生）；未配置时有附件的任务无法外发 */
  attachmentKey: Buffer | null;
  /** 15：上游产物读取地址的签名密钥（与附件分开派生）；未配置时引用产物的节点无法外发 */
  artifactKey?: Buffer | null;
  /** 外部 Agent 可访问的平台 API 地址（附件读取） */
  publicApiBaseUrl: string;
  /** 09 长任务支持：接口测试端到端查询按主机解密凭据；未配置主密钥时为空 */
  credentialWrapper?: credentials.KeyWrapper | null;
  /** 事件事务提交后发布 Run 通知（14 SSE）；失败只告警，订阅方按序号补拉 */
  notify?: (runId: string) => Promise<void>;
}

interface VersionRow {
  id: string;
  agentId: string;
  version: number;
  snapshot: unknown;
  protocolVersion: string;
  executionMode: string;
  limits: unknown;
  endpoint: {
    executeUrl: string;
    statusUrlTemplate: string | null;
    cancelUrlTemplate?: string | null;
  } | null;
  capabilities: { capabilityId: string; inputSchema: unknown; outputSchema: unknown }[];
}

/** 由冻结的 Agent 版本构造网关目标（版本快照即发布时的草稿）。 */
export function targetOf(v: VersionRow, capabilityId: string): GatewayTarget {
  if (!v.endpoint) throw new Error('版本缺少 Endpoint');
  const snap = (v.snapshot ?? {}) as Record<string, unknown>;
  const cap = v.capabilities.find((c) => c.capabilityId === capabilityId) ?? v.capabilities[0];
  const types = snap.allowedArtifactTypes;
  return {
    agentId: v.agentId,
    agentVersionId: v.id,
    version: v.version,
    protocolVersion: v.protocolVersion as GatewayTarget['protocolVersion'],
    executionMode: v.executionMode === 'async' ? 'async' : 'sync',
    executeUrl: v.endpoint.executeUrl,
    statusUrlTemplate: v.endpoint.statusUrlTemplate,
    cancelUrlTemplate: v.endpoint.cancelUrlTemplate ?? null,
    inputSchema: cap?.inputSchema ?? {},
    outputSchema: cap?.outputSchema ?? {},
    allowedArtifactTypes: Array.isArray(types) ? (types as string[]) : ['text'],
    timeoutSeconds: agentTimeoutSeconds(v.limits, v.snapshot),
    idempotencySupported: snap.idempotencySupported === true,
  };
}

/**
 * 凭据告警（REQ-006：401/403 额外标记凭据告警；PRD §8.7）：网关对服务方拒绝平台凭据的响应带 credentialAlert，
 * 同步调用与状态查询统一写结构化告警日志（alert 字段供日志告警规则匹配），不含凭据与原始响应。
 */
export function alertCredential(
  logger: Logger,
  outcome: { kind: string; credentialAlert?: boolean; code?: string },
  ctx: {
    agentId: string;
    agentVersionId: string;
    invocationId: string;
    phase: 'invoke' | 'status';
  },
): void {
  if (outcome.kind !== 'failed' || !outcome.credentialAlert) return;
  recordCredentialRejection(ctx.phase);
  logger.warn(
    { alert: 'AGENT_CREDENTIAL_REJECTED', errorCode: outcome.code, ...ctx },
    'agent rejected platform credential',
  );
}
