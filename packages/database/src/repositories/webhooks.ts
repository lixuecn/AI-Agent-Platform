import { randomBytes } from 'node:crypto';
import { type KeyWrapper, maskTail, openSecret, sealSecret } from './credentials';
import { type Db, inTransaction, type TransactionClient } from './db';

/**
 * 20 回调签名密钥（REQ-001）：每个 Agent 独立，与服务访问凭据、模型 Key 分开。
 * - 平台生成随机密钥，明文只在生成响应中返回一次，之后只显示末尾 4 位；
 * - 信封加密保存（与服务凭据同一主密钥），验签时解密；
 * - 轮换后旧密钥保留 24 小时宽限期，期间两把都能验签；再次轮换时更早的旧密钥立即销毁（最多两把有效）。
 */

export const WEBHOOK_SECRET_PREFIX = 'whsec_';
export const WEBHOOK_SECRET_GRACE_MS = 24 * 60 * 60 * 1000;

const aadFor = (agentId: string, version: number) =>
  Buffer.from(`agent-webhook-secret:${agentId}:${version}`);

export class WebhookSecretConflictError extends Error {
  constructor() {
    super('回调密钥已在其他页面变更，请刷新后重试');
    this.name = 'WebhookSecretConflictError';
  }
}

export interface WebhookSecretSummary {
  /** 当前密钥版本，未生成为 0（轮换请求携带它防止重复轮换） */
  version: number;
  current: { version: number; maskedTail: string; createdAt: Date } | null;
  /** 宽限期内仍可验签的旧密钥 */
  previous: { version: number; maskedTail: string; validUntil: Date } | null;
}

const DESTROYED = {
  ciphertext: null,
  iv: null,
  authTag: null,
  wrappedKey: null,
} as const;

export async function webhookSecretSummary(
  db: Db,
  agentId: string,
  now = new Date(),
): Promise<WebhookSecretSummary> {
  const rows = await db.agentWebhookSecret.findMany({
    where: { agentId, destroyedAt: null, OR: [{ validUntil: null }, { validUntil: { gt: now } }] },
    orderBy: { version: 'desc' },
    select: { version: true, maskedTail: true, createdAt: true, validUntil: true },
  });
  const current = rows.find((r) => r.validUntil === null) ?? null;
  const previous = rows.find((r) => r.validUntil !== null) ?? null;
  return {
    version: current?.version ?? 0,
    current: current && {
      version: current.version,
      maskedTail: current.maskedTail,
      createdAt: current.createdAt,
    },
    previous: previous && {
      version: previous.version,
      maskedTail: previous.maskedTail,
      validUntil: previous.validUntil!,
    },
  };
}

/**
 * 生成或轮换回调密钥。`expectedVersion` 是调用方看到的当前版本（未生成为 0），不一致抛冲突，
 * 双击或旧页面不会连续轮换两次而把仍在用的密钥挤掉。在 Agent 行锁内串行。
 * 返回的 `secret` 是明文，只能放进本次响应，不得写日志或审计。
 */
export async function rotateWebhookSecret(
  db: Db,
  wrapper: KeyWrapper,
  input: { agentId: string; userId: string; expectedVersion: number; now?: Date },
): Promise<{ secret: string; summary: WebhookSecretSummary; rotated: boolean }> {
  const now = input.now ?? new Date();
  return inTransaction(db, async (tx) => {
    await tx.$queryRaw`SELECT id FROM agents WHERE id = ${input.agentId}::uuid FOR UPDATE`;
    const current = await tx.agentWebhookSecret.findFirst({
      where: { agentId: input.agentId, validUntil: null, destroyedAt: null },
    });
    if ((current?.version ?? 0) !== input.expectedVersion) throw new WebhookSecretConflictError();
    // 宽限期内的更早旧密钥、已过期未销毁的旧密钥：一并销毁，保证轮换后最多两把有效
    await tx.agentWebhookSecret.updateMany({
      where: { agentId: input.agentId, destroyedAt: null, validUntil: { not: null } },
      data: { ...DESTROYED, destroyedAt: now },
    });
    if (current)
      await tx.agentWebhookSecret.update({
        where: { id: current.id },
        data: { validUntil: new Date(now.getTime() + WEBHOOK_SECRET_GRACE_MS) },
      });
    const last = await tx.agentWebhookSecret.findFirst({
      where: { agentId: input.agentId },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    const version = (last?.version ?? 0) + 1;
    const secret = `${WEBHOOK_SECRET_PREFIX}${randomBytes(32).toString('base64url')}`;
    await tx.agentWebhookSecret.create({
      data: {
        agentId: input.agentId,
        version,
        ...sealSecret(wrapper, secret, aadFor(input.agentId, version)),
        maskedTail: maskTail(secret),
        createdById: input.userId,
        createdAt: now,
      },
    });
    return { secret, summary: await webhookSecretSummary(tx, input.agentId, now), rotated: !!current };
  });
}

/**
 * 验签使用的密钥明文（当前 + 宽限期内的旧密钥，新的在前）。调用方用完后清零。
 * 过期的旧密钥不返回（之后由清理任务销毁密文）。
 */
export async function webhookVerificationKeys(
  db: Db,
  wrapper: KeyWrapper,
  agentId: string,
  now = new Date(),
): Promise<Buffer[]> {
  const rows = await db.agentWebhookSecret.findMany({
    where: { agentId, destroyedAt: null, OR: [{ validUntil: null }, { validUntil: { gt: now } }] },
    orderBy: { version: 'desc' },
  });
  const keys: Buffer[] = [];
  for (const r of rows) {
    if (!r.ciphertext || !r.iv || !r.authTag || !r.wrappedKey) continue;
    keys.push(
      openSecret(
        wrapper,
        {
          ciphertext: r.ciphertext,
          iv: r.iv,
          authTag: r.authTag,
          wrappedKey: r.wrappedKey,
          keyVersion: r.keyVersion,
        },
        aadFor(agentId, r.version),
      ),
    );
  }
  return keys;
}

/** 销毁宽限期已过的旧密钥密文（恢复任务定时调用）。返回销毁条数。 */
export async function destroyExpiredWebhookSecrets(
  db: Db | TransactionClient,
  now = new Date(),
): Promise<number> {
  const r = await db.agentWebhookSecret.updateMany({
    where: { destroyedAt: null, validUntil: { lte: now } },
    data: { ...DESTROYED, destroyedAt: now },
  });
  return r.count;
}
