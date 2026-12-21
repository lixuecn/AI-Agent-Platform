import {
  CAPABILITY_SEEDS,
  type ExecutableReason,
  normalizeHostname,
} from '@agent-studio/contracts';
import type { AgentVersion, AgentEndpoint, AgentCapability } from '../generated/prisma/client';
import type { Db } from './db';

/** 幂等写入 P0 能力字典（07 REQ-001）：只补缺失条目，不覆盖管理员修改过的名称与启用状态。 */
export async function seedCapabilities(db: Db): Promise<void> {
  // ON CONFLICT DO NOTHING：并发调用（多个 E2E worker 同时初始化）不会因主键冲突失败；
  // Prisma 的 upsert 是先查后插，并发时会撞主键
  await db.capability.createMany({
    data: CAPABILITY_SEEDS.map((c, i) => ({ ...c, sortOrder: i })),
    skipDuplicates: true,
  });
}

/** PRD §4.4 Health（10 维护）。 */
export type HealthState = 'UNKNOWN' | 'HEALTHY' | 'DEGRADED' | 'OFFLINE';

/**
 * 当前健康状态（10 DES-001）。从未探测过视为 UNKNOWN；状态属于旧版本时（刚发布新版本、尚未探测）
 * 同样视为 UNKNOWN，旧版本的 OFFLINE 不会挡住新版本。
 */
export async function healthStateOf(db: Db, agentId: string): Promise<HealthState> {
  const s = await db.agentHealthState.findUnique({
    where: { agentId },
    select: { status: true, agentVersionId: true, agent: { select: { currentVersionId: true } } },
  });
  if (!s || s.agentVersionId !== s.agent.currentVersionId) return 'UNKNOWN';
  return s.status;
}

export interface ExecutableVersion {
  agentId: string;
  developerId: string;
  version: AgentVersion & { endpoint: AgentEndpoint | null; capabilities: AgentCapability[] };
}

export type ExecutableResult =
  { ok: true; value: ExecutableVersion } | { ok: false; reason: ExecutableReason };

export interface ResolveOptions {
  /**
   * 指定版本号（运行中的调用锁定版本）；省略时取当前版本。
   * 指定版本时仍按 Agent 当前状态与可见性判定；已建立调用的历史版本授权由调用记录（12/13）负责。
   */
  version?: number;
  /** 访问者用户 ID：私有 Agent 只对所有者可见。 */
  viewerId?: string | null;
  /** 健康状态来源；默认读取 10 维护的 agent_health_states（OFFLINE 不可执行）。 */
  healthOf?: (agentId: string) => Promise<HealthState>;
}

/**
 * 可执行判定（07 REQ-006）：供市场、调度、网关调用。
 * 依次检查：存在、禁用、暂停、已发布、开发者身份有效、可见性、凭据有效、健康；指定版本时该版本必须属于此 Agent。
 */
export async function resolveExecutableVersion(
  db: Db,
  agentId: string,
  opts: ResolveOptions = {},
): Promise<ExecutableResult> {
  const agent = await db.agent.findUnique({
    where: { id: agentId },
    include: { developer: { include: { developerProfile: true } } },
  });
  if (!agent) return { ok: false, reason: 'NOT_FOUND' };
  if (agent.status === 'DISABLED') return { ok: false, reason: 'DISABLED' };
  if (agent.status === 'PAUSED') return { ok: false, reason: 'PAUSED' };
  if (agent.status !== 'PUBLISHED' || !agent.currentVersionId)
    return { ok: false, reason: 'NOT_PUBLISHED' };
  const dev = agent.developer;
  if (
    dev.status !== 'ACTIVE' ||
    !dev.roles.includes('DEVELOPER') ||
    dev.developerProfile?.status !== 'APPROVED'
  )
    return { ok: false, reason: 'DEVELOPER_INACTIVE' };

  const version = await db.agentVersion.findFirst({
    where:
      opts.version === undefined
        ? { id: agent.currentVersionId }
        : { agentId, version: opts.version },
    include: { endpoint: true, capabilities: true },
  });
  if (!version) return { ok: false, reason: 'NOT_PUBLISHED' };
  // 可见性同时看当前版本与所取版本：指定公开的旧版本号不能绕过当前已改为私有的设置
  const isOwner = opts.viewerId === agent.developerId;
  if ((version.visibility === 'PRIVATE' || agent.visibility !== 'PUBLIC') && !isOwner)
    return { ok: false, reason: 'PRIVATE' };
  // 08：版本引用的凭据必须有效，且在该版本的执行主机上有可解密版本（撤销或未授权的主机一律不可执行）
  const host = normalizeHostname(version.endpoint?.executeUrl);
  const credential =
    version.credentialRef && host
      ? await db.agentCredential.findFirst({
          where: {
            id: version.credentialRef,
            status: 'ACTIVE',
            versions: { some: { host, destroyedAt: null } },
          },
          select: { id: true },
        })
      : null;
  if (!credential) return { ok: false, reason: 'CREDENTIAL_REVOKED' };
  const health = opts.healthOf ? await opts.healthOf(agentId) : await healthStateOf(db, agentId);
  if (health === 'OFFLINE') return { ok: false, reason: 'OFFLINE' };
  return { ok: true, value: { agentId, developerId: agent.developerId, version } };
}
