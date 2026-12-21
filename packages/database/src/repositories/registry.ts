import {
  CAPABILITY_SEEDS,
  type ExecutableReason,
  normalizeHostname,
} from '@agent-studio/contracts';
import type {
  AgentCapability,
  AgentEndpoint,
  AgentPricing,
  AgentVersion,
} from '../generated/prisma/client';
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

interface JudgeAgent {
  status: string;
  currentVersionId: string | null;
  visibility: string | null;
  developerId: string;
  developer: { status: string; roles: string[]; developerProfile: { status: string } | null };
}

/**
 * 可执行判定规则（07 REQ-006，单处定义）：单个判定与批量判定共用。
 * 依次检查：禁用、暂停、已发布、开发者身份有效、可见性、凭据有效、健康。返回 null 表示可执行。
 */
function judgeExecutable(
  agent: JudgeAgent,
  version: Pick<AgentVersion, 'visibility'> | null,
  credentialOk: boolean,
  health: HealthState,
  viewerId: string | null | undefined,
): ExecutableReason | null {
  if (agent.status === 'DISABLED') return 'DISABLED';
  if (agent.status === 'PAUSED') return 'PAUSED';
  if (agent.status !== 'PUBLISHED' || !agent.currentVersionId) return 'NOT_PUBLISHED';
  const dev = agent.developer;
  if (
    dev.status !== 'ACTIVE' ||
    !dev.roles.includes('DEVELOPER') ||
    dev.developerProfile?.status !== 'APPROVED'
  )
    return 'DEVELOPER_INACTIVE';
  if (!version) return 'NOT_PUBLISHED';
  // 可见性同时看当前版本与所取版本：指定公开的旧版本号不能绕过当前已改为私有的设置
  const isOwner = viewerId === agent.developerId;
  if ((version.visibility === 'PRIVATE' || agent.visibility !== 'PUBLIC') && !isOwner)
    return 'PRIVATE';
  if (!credentialOk) return 'CREDENTIAL_REVOKED';
  if (health === 'OFFLINE') return 'OFFLINE';
  return null;
}

/** 版本引用的凭据有效，且在该版本的执行主机上有可解密版本（08：撤销或未授权的主机一律不可执行）。 */
function credentialKey(credentialRef: string | null, executeUrl: string | undefined) {
  const host = normalizeHostname(executeUrl);
  return credentialRef && host ? `${credentialRef}|${host}` : null;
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
  const early = judgeExecutable(
    agent,
    { visibility: 'PUBLIC' },
    true,
    'UNKNOWN',
    agent.developerId,
  );
  if (early) return { ok: false, reason: early };
  const version = await db.agentVersion.findFirst({
    where:
      opts.version === undefined
        ? { id: agent.currentVersionId! }
        : { agentId, version: opts.version },
    include: { endpoint: true, capabilities: true },
  });
  const key = version ? credentialKey(version.credentialRef, version.endpoint?.executeUrl) : null;
  const credentialOk = key
    ? !!(await db.agentCredential.findFirst({
        where: {
          id: version!.credentialRef!,
          status: 'ACTIVE',
          versions: { some: { host: key.split('|')[1]!, destroyedAt: null } },
        },
        select: { id: true },
      }))
    : false;
  // 健康最后读取：前面的检查不通过时不需要
  const reason0 = judgeExecutable(agent, version, credentialOk, 'UNKNOWN', opts.viewerId);
  if (reason0) return { ok: false, reason: reason0 };
  const health = opts.healthOf ? await opts.healthOf(agentId) : await healthStateOf(db, agentId);
  const reason = judgeExecutable(agent, version, credentialOk, health, opts.viewerId);
  if (reason) return { ok: false, reason };
  return { ok: true, value: { agentId, developerId: agent.developerId, version: version! } };
}

export interface BatchExecutable {
  agentId: string;
  developerId: string;
  /** null 表示可执行；OFFLINE 时 version 仍返回（市场展示离线服务但不可调用）。 */
  reason: ExecutableReason | null;
  health: HealthState;
  /** 服务方公开资料（市场展示显示名与简介，不含联系邮箱） */
  developerProfile: { displayName: string; bio: string } | null;
  version:
    | (AgentVersion & {
        endpoint: AgentEndpoint | null;
        capabilities: AgentCapability[];
        pricing: AgentPricing | null;
      })
    | null;
}

/**
 * 批量可执行判定（12 市场与匹配）：同一套规则（judgeExecutable），按当前版本判定，固定次数的查询。
 * 返回每个存在的 Agent 的判定结果与当前版本（含价格版本）。
 */
export async function resolveExecutableVersions(
  db: Db,
  agentIds: string[],
  opts: { viewerId?: string | null } = {},
): Promise<Map<string, BatchExecutable>> {
  const ids = [...new Set(agentIds)];
  const out = new Map<string, BatchExecutable>();
  if (ids.length === 0) return out;
  const agents = await db.agent.findMany({
    where: { id: { in: ids } },
    include: {
      developer: { include: { developerProfile: true } },
      currentVersion: { include: { endpoint: true, capabilities: true, pricing: true } },
      healthState: { select: { status: true, agentVersionId: true } },
    },
  });
  const keys = agents.flatMap((a) => {
    const v = a.currentVersion;
    const k = v ? credentialKey(v.credentialRef, v.endpoint?.executeUrl) : null;
    return k ? [k] : [];
  });
  const validKeys = new Set<string>();
  if (keys.length > 0) {
    const rows = await db.agentCredentialVersion.findMany({
      where: {
        credentialId: { in: [...new Set(keys.map((k) => k.split('|')[0]!))] },
        destroyedAt: null,
        credential: { status: 'ACTIVE' },
      },
      select: { credentialId: true, host: true },
    });
    for (const r of rows) validKeys.add(`${r.credentialId}|${r.host}`);
  }
  for (const a of agents) {
    const v = a.currentVersion;
    const key = v ? credentialKey(v.credentialRef, v.endpoint?.executeUrl) : null;
    const health: HealthState =
      a.healthState && v && a.healthState.agentVersionId === v.id
        ? a.healthState.status
        : 'UNKNOWN';
    out.set(a.id, {
      agentId: a.id,
      developerId: a.developerId,
      reason: judgeExecutable(a, v, !!key && validKeys.has(key), health, opts.viewerId),
      health,
      developerProfile: a.developer.developerProfile
        ? {
            displayName: a.developer.developerProfile.displayName,
            bio: a.developer.developerProfile.bio,
          }
        : null,
      version: v,
    });
  }
  return out;
}
