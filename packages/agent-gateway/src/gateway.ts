import { PROTOCOL_VERSION } from '@agent-studio/contracts';
import { failure, type ClassifyContext } from './classify';
import { executeLegacy } from './adapters/legacy-messages';
import { cancelHttpV1, executeHttpV1, queryStatusHttpV1 } from './adapters/marketplace-http-v1';
import type { AdapterContext } from './adapters/common';
import { schemaIssues } from './schema';
import type { SafeHttpClient } from './transport/safe-client';
import type {
  CancelOutcome,
  CredentialResolver,
  GatewayTarget,
  InvocationFailure,
  InvocationOutcome,
  InvokeParams,
  StatusOutcome,
  StatusParams,
} from './types';

export interface AgentGatewayOptions {
  client: SafeHttpClient;
  credentials: CredentialResolver;
}

/** legacy-messages 一律视为不支持幂等（PRD §8.8）。 */
export const isIdempotent = (t: GatewayTarget) =>
  t.protocolVersion === PROTOCOL_VERSION && t.idempotencySupported;

/**
 * 平台调用外部 Agent 的唯一入口（09 REQ-002.01，FR-05）：
 * 外发授权 → 输入 Schema → 加载凭据 → 选择适配器 → 统一结果。
 * Invocation 持久化、重试编排、轮询调度由 13 负责；本类不写数据库、不记录凭据。
 */
export class AgentGateway {
  constructor(private readonly opts: AgentGatewayOptions) {}

  async invoke(p: InvokeParams): Promise<InvocationOutcome> {
    const base: ClassifyContext = { idempotent: isIdempotent(p.target) };
    if (!p.outboundConsent)
      return failure(
        'FAILED_PERMANENT',
        'CONSENT_REQUIRED',
        '用户尚未确认把任务数据发给该外部服务',
        false,
        base,
      );
    const issues = schemaIssues(p.target.inputSchema, p.input);
    if (issues.length > 0)
      return failure(
        'FAILED_PERMANENT',
        'INPUT_INVALID',
        `输入不符合 inputSchema：${issues.join('；')}`,
        false,
        base,
      );
    const ctx = await this.context(p.target, base);
    if ('kind' in ctx) return ctx;
    return p.target.protocolVersion === PROTOCOL_VERSION
      ? executeHttpV1(p, ctx)
      : executeLegacy(p, ctx);
  }

  async queryStatus(p: StatusParams): Promise<StatusOutcome> {
    const base: ClassifyContext = { idempotent: isIdempotent(p.target) };
    if (p.target.protocolVersion !== PROTOCOL_VERSION)
      return failure(
        'FAILED_PERMANENT',
        'AGENT_ENDPOINT_GONE',
        'legacy-messages 不支持状态查询',
        false,
        base,
      );
    const ctx = await this.context(p.target, base);
    if ('kind' in ctx) return ctx;
    return queryStatusHttpV1(p, ctx);
  }

  /** 20 远程取消：只支持 marketplace-http-v1 且注册了取消地址的版本。 */
  async cancel(p: StatusParams): Promise<CancelOutcome> {
    const base: ClassifyContext = { idempotent: true };
    if (p.target.protocolVersion !== PROTOCOL_VERSION)
      return failure(
        'FAILED_PERMANENT',
        'AGENT_ENDPOINT_GONE',
        'legacy-messages 不支持取消',
        false,
        base,
      );
    const ctx = await this.context(p.target, base);
    if ('kind' in ctx) return ctx;
    return cancelHttpV1(p, ctx);
  }

  private async context(
    target: GatewayTarget,
    base: ClassifyContext,
  ): Promise<AdapterContext | InvocationFailure> {
    let token: string;
    try {
      const cred = await this.opts.credentials.resolve(target);
      if (cred.authType !== 'bearer') throw new Error('unsupported auth type');
      token = cred.secret.reveal();
    } catch {
      return failure(
        'FAILED_PERMANENT',
        'CREDENTIAL_UNAVAILABLE',
        '服务凭据不可用（未配置、已撤销或主机不匹配）',
        false,
        base,
      );
    }
    return { client: this.opts.client, token, classify: { ...base, secrets: [token] } };
  }
}
