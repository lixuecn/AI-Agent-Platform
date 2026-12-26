import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { normalizeHostname } from '@agent-studio/contracts';
import { type Db, inTransaction, type TransactionClient } from './db';

/**
 * 服务访问凭据（08 REQ-002、REQ-003）：信封加密。
 * - 每个凭据版本生成随机数据密钥，用 AES-256-GCM 加密凭据；
 * - 数据密钥由主密钥（KeyWrapper）加密后保存；
 * - 附加认证数据绑定“凭据 ID + 版本 + 主机 + 主密钥版本”，密文不能被挪到其他行使用；
 * - 每个密文版本绑定目标主机：只有执行地址为该主机的发布版本能解密（换主机后旧版本拿不到新主机的凭据）；
 * - 同主机替换或撤销时销毁旧密文与包装密钥（加密粉碎），旧密文不可能再被解密；
 * - 写入携带调用方看到的修订号，在行锁内条件更新，旧页面或离线恢复的请求不能覆盖撤销。
 */

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export const CREDENTIAL_SECRET_MIN = 16;
export const CREDENTIAL_SECRET_MAX = 4096;

/** 主密钥封装接口：默认使用环境变量主密钥，保留接入外部 KMS 的扩展点。 */
export interface KeyWrapper {
  /** 新包装使用的主密钥版本。 */
  readonly keyVersion: number;
  wrap(dataKey: Buffer, aad: Buffer): Buffer;
  unwrap(wrapped: Buffer, aad: Buffer, keyVersion: number): Buffer;
}

export class CredentialKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialKeyError';
  }
}

/** 解析 base64 编码的 32 字节主密钥；格式不对时抛错（不回显密钥内容）。 */
export function parseMasterKey(base64: string): Buffer {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== KEY_BYTES || key.toString('base64') !== base64.trim())
    throw new CredentialKeyError('CREDENTIALS_MASTER_KEY 必须是 32 字节密钥的 base64 编码');
  return key;
}

function seal(key: Buffer, plaintext: Buffer, aad: Buffer) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv, ciphertext, authTag: cipher.getAuthTag() };
}

function open(
  key: Buffer,
  parts: { iv: Buffer; ciphertext: Buffer; authTag: Buffer },
  aad: Buffer,
) {
  const decipher = createDecipheriv(ALGORITHM, key, parts.iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(parts.authTag);
  return Buffer.concat([decipher.update(parts.ciphertext), decipher.final()]);
}

/** 环境变量主密钥的封装实现。包装结果为 iv(12) | tag(16) | 密文(32)。 */
export function createEnvKeyWrapper(masterKeyBase64: string, keyVersion = 1): KeyWrapper {
  const master = parseMasterKey(masterKeyBase64);
  const keyAad = (aad: Buffer, v: number) => Buffer.concat([aad, Buffer.from(`|key:${v}`)]);
  return {
    keyVersion,
    wrap(dataKey, aad) {
      const { iv, ciphertext, authTag } = seal(master, dataKey, keyAad(aad, keyVersion));
      return Buffer.concat([iv, authTag, ciphertext]);
    },
    unwrap(wrapped, aad, v) {
      if (v !== keyVersion) throw new CredentialKeyError(`缺少主密钥版本 ${v}`);
      return open(
        master,
        {
          iv: wrapped.subarray(0, IV_BYTES),
          authTag: wrapped.subarray(IV_BYTES, IV_BYTES + TAG_BYTES),
          ciphertext: wrapped.subarray(IV_BYTES + TAG_BYTES),
        },
        keyAad(aad, v),
      );
    },
  };
}

/** 信封加密后的密文各部分（20 回调密钥与服务凭据共用同一主密钥与算法）。 */
export interface SealedSecret {
  ciphertext: Uint8Array<ArrayBuffer>;
  iv: Uint8Array<ArrayBuffer>;
  authTag: Uint8Array<ArrayBuffer>;
  wrappedKey: Uint8Array<ArrayBuffer>;
  keyVersion: number;
}

/** 用随机数据密钥加密明文，数据密钥由主密钥包装；aad 绑定密文所属的行。 */
export function sealSecret(wrapper: KeyWrapper, plaintext: string, aad: Buffer): SealedSecret {
  const dataKey = randomBytes(KEY_BYTES);
  try {
    const sealed = seal(dataKey, Buffer.from(plaintext, 'utf8'), aad);
    return {
      ciphertext: new Uint8Array(sealed.ciphertext),
      iv: new Uint8Array(sealed.iv),
      authTag: new Uint8Array(sealed.authTag),
      wrappedKey: new Uint8Array(wrapper.wrap(dataKey, aad)),
      keyVersion: wrapper.keyVersion,
    };
  } finally {
    dataKey.fill(0);
  }
}

/** sealSecret 的逆操作；返回的 Buffer 用完后由调用方清零。 */
export function openSecret(
  wrapper: KeyWrapper,
  parts: {
    ciphertext: Uint8Array;
    iv: Uint8Array;
    authTag: Uint8Array;
    wrappedKey: Uint8Array;
    keyVersion: number;
  },
  aad: Buffer,
): Buffer {
  const dataKey = wrapper.unwrap(Buffer.from(parts.wrappedKey), aad, parts.keyVersion);
  try {
    return open(
      dataKey,
      {
        iv: Buffer.from(parts.iv),
        ciphertext: Buffer.from(parts.ciphertext),
        authTag: Buffer.from(parts.authTag),
      },
      aad,
    );
  } finally {
    dataKey.fill(0);
  }
}

const aadFor = (credentialId: string, version: number, host: string) =>
  Buffer.from(`agent-credential:${credentialId}:${version}:${host}`);

/**
 * 解密后的凭据。序列化、日志与 util.inspect 都只得到占位符，
 * 必须显式调用 reveal() 才能取得明文（只应在构造出站请求头时调用）。
 */
export class SecretValue {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  reveal(): string {
    return this.#value;
  }
  toString(): string {
    return '[REDACTED]';
  }
  toJSON(): string {
    return '[REDACTED]';
  }
  [inspect.custom](): string {
    return 'SecretValue([REDACTED])';
  }
}

export function maskTail(secret: string): string {
  return secret.slice(-4);
}

export interface CredentialSummary {
  credentialRef: string;
  authType: string;
  status: 'ACTIVE' | 'REVOKED';
  /** 修订号：写入请求必须携带，不一致返回冲突 */
  revision: number;
  version: number;
  /** 指定主机上可用凭据的末尾 4 位；该主机未配置时为 null */
  maskedTail: string | null;
  /** 指定主机上是否有可解密的凭据 */
  hostConfigured: boolean;
  updatedAt: Date;
}

export class CredentialConflictError extends Error {
  constructor() {
    super('服务凭据已在其他页面变更，请刷新后重试');
    this.name = 'CredentialConflictError';
  }
}

async function lockCredential(tx: TransactionClient, agentId: string) {
  await tx.$queryRaw`SELECT id FROM agent_credentials WHERE agent_id = ${agentId}::uuid FOR UPDATE`;
  return tx.agentCredential.findUnique({ where: { agentId } });
}

async function destroyLiveVersions(tx: TransactionClient, credentialId: string, host?: string) {
  await tx.agentCredentialVersion.updateMany({
    where: { credentialId, destroyedAt: null, ...(host ? { host } : {}) },
    data: { ciphertext: null, iv: null, authTag: null, wrappedKey: null, destroyedAt: new Date() },
  });
}

async function summarize(
  db: Db,
  c: {
    id: string;
    authType: string;
    status: 'ACTIVE' | 'REVOKED';
    revision: number;
    currentVersion: number;
    updatedAt: Date;
  },
  host: string | null,
): Promise<CredentialSummary> {
  const live =
    host && c.status === 'ACTIVE'
      ? await db.agentCredentialVersion.findFirst({
          where: { credentialId: c.id, host, destroyedAt: null },
          select: { maskedTail: true },
        })
      : null;
  return {
    credentialRef: c.id,
    authType: c.authType,
    status: c.status,
    revision: c.revision,
    version: c.currentVersion,
    maskedTail: live?.maskedTail ?? null,
    hostConfigured: !!live,
    updatedAt: c.updatedAt,
  };
}

/**
 * 写入或替换凭据：credentialRef 不变，生成绑定目标主机的新版本，并销毁同主机的旧版本密文。
 * `expectedRevision` 为调用方看到的修订号（未配置过为 0），不一致抛 CredentialConflictError。
 * 调用方负责校验归属、长度与主机。
 */
export async function putCredential(
  db: Db,
  wrapper: KeyWrapper,
  input: {
    developerId: string;
    agentId: string;
    host: string;
    secret: string;
    expectedRevision: number;
    authType?: 'bearer';
  },
): Promise<CredentialSummary> {
  return inTransaction(db, async (tx) => {
    // 并发首次写入：先插入占位行（冲突时忽略），再加锁读取，保证同一 Agent 只有一个凭据
    await tx.$executeRaw`
      INSERT INTO agent_credentials (id, developer_id, agent_id, updated_at)
      VALUES (gen_random_uuid(), ${input.developerId}::uuid, ${input.agentId}::uuid, now())
      ON CONFLICT (agent_id) DO NOTHING`;
    const current = (await lockCredential(tx, input.agentId))!;
    if (current.revision !== input.expectedRevision) throw new CredentialConflictError();
    const version = current.currentVersion + 1;
    const maskedTail = maskTail(input.secret);
    const aad = aadFor(current.id, version, input.host);
    const dataKey = randomBytes(KEY_BYTES);
    try {
      const sealed = seal(dataKey, Buffer.from(input.secret, 'utf8'), aad);
      const wrappedKey = wrapper.wrap(dataKey, aad);
      await destroyLiveVersions(tx, current.id, input.host);
      await tx.agentCredentialVersion.create({
        data: {
          credentialId: current.id,
          version,
          host: input.host,
          ciphertext: new Uint8Array(sealed.ciphertext),
          iv: new Uint8Array(sealed.iv),
          authTag: new Uint8Array(sealed.authTag),
          wrappedKey: new Uint8Array(wrappedKey),
          keyVersion: wrapper.keyVersion,
          maskedTail,
        },
      });
    } finally {
      dataKey.fill(0);
    }
    const updated = await tx.agentCredential.update({
      where: { id: current.id },
      data: {
        status: 'ACTIVE',
        revokedAt: null,
        currentVersion: version,
        revision: { increment: 1 },
        maskedTail,
        authType: input.authType ?? 'bearer',
      },
    });
    return summarize(tx, updated, input.host);
  });
}

/**
 * 撤销凭据：状态改为 REVOKED 并销毁所有主机的密文；引用它的版本随即不可执行。
 * 传入 `expectedRevision` 时在行锁内校验，不一致抛 CredentialConflictError（晚到的撤销不能销毁之后写入的新凭据）。
 * `changed` 表示本次是否实际发生了 ACTIVE → REVOKED（审计只依据它）。未配置返回 null。
 */
export async function revokeCredential(
  db: Db,
  agentId: string,
  opts: { expectedRevision?: number } = {},
): Promise<{ summary: CredentialSummary; changed: boolean } | null> {
  return inTransaction(db, async (tx) => {
    const current = await lockCredential(tx, agentId);
    if (!current) return null;
    if (opts.expectedRevision !== undefined && current.revision !== opts.expectedRevision)
      throw new CredentialConflictError();
    if (current.status === 'REVOKED')
      return { summary: await summarize(tx, current, null), changed: false };
    await destroyLiveVersions(tx, current.id);
    const updated = await tx.agentCredential.update({
      where: { id: current.id },
      data: { status: 'REVOKED', revokedAt: new Date(), revision: { increment: 1 } },
    });
    return { summary: await summarize(tx, updated, null), changed: true };
  });
}

export async function credentialOf(
  db: Db,
  agentId: string,
  host: string | null,
): Promise<CredentialSummary | null> {
  const c = await db.agentCredential.findUnique({ where: { agentId } });
  return c ? summarize(db, c, host) : null;
}

/**
 * 提交审核与发布使用的凭据引用：凭据有效且在该主机上有可解密版本时返回 credentialRef。
 * `lock: true` 时必须在调用方事务内使用：先锁定凭据行，与替换、撤销串行（发布时复核不会读到随后被撤销的状态）。
 */
export async function usableCredentialRef(
  db: Db,
  agentId: string,
  host: string,
  opts: { lock?: boolean } = {},
): Promise<string | null> {
  if (opts.lock)
    await db.$queryRaw`SELECT id FROM agent_credentials WHERE agent_id = ${agentId}::uuid FOR UPDATE`;
  const c = await db.agentCredential.findUnique({ where: { agentId } });
  if (c?.status !== 'ACTIVE') return null;
  const live = await db.agentCredentialVersion.count({
    where: { credentialId: c.id, host, destroyedAt: null },
  });
  return live > 0 ? c.id : null;
}

export type CredentialUnavailableReason =
  'NOT_REFERENCED' | 'REVOKED' | 'MISSING' | 'HOST_MISMATCH';

export class CredentialUnavailableError extends Error {
  constructor(readonly reason: CredentialUnavailableReason) {
    super(`服务凭据不可用：${reason}`);
    this.name = 'CredentialUnavailableError';
  }
}

/**
 * 网关在调用瞬间解密凭据（08 REQ-003）。版本必须引用该凭据，凭据必须有效。
 * 返回的 SecretValue 不会被序列化进日志、事件、队列载荷或数据库。
 */
export async function resolveForInvocation(
  db: Db,
  wrapper: KeyWrapper,
  credentialRef: string,
  agentVersionId: string,
): Promise<{ authType: string; secret: SecretValue }> {
  const version = await db.agentVersion.findUnique({
    where: { id: agentVersionId },
    select: { credentialRef: true, endpoint: { select: { executeUrl: true } } },
  });
  if (!version || version.credentialRef !== credentialRef)
    throw new CredentialUnavailableError('NOT_REFERENCED');
  // 只解密授权给该版本执行主机的凭据
  const host = normalizeHostname(version.endpoint?.executeUrl);
  if (!host) throw new CredentialUnavailableError('HOST_MISMATCH');
  const credential = await db.agentCredential.findUnique({
    where: { id: credentialRef },
    include: { versions: { where: { destroyedAt: null, host } } },
  });
  return decryptLive(wrapper, credential);
}

type CredentialWithLive = {
  id: string;
  authType: string;
  status: 'ACTIVE' | 'REVOKED';
  versions: {
    version: number;
    host: string;
    keyVersion: number;
    ciphertext: Uint8Array | null;
    iv: Uint8Array | null;
    authTag: Uint8Array | null;
    wrappedKey: Uint8Array | null;
  }[];
};

function decryptLive(
  wrapper: KeyWrapper,
  credential: CredentialWithLive | null,
): { authType: string; secret: SecretValue } {
  if (!credential) throw new CredentialUnavailableError('MISSING');
  if (credential.status !== 'ACTIVE') throw new CredentialUnavailableError('REVOKED');
  const live = credential.versions[0];
  if (!live) throw new CredentialUnavailableError('HOST_MISMATCH');
  if (!live.ciphertext || !live.iv || !live.authTag || !live.wrappedKey)
    throw new CredentialUnavailableError('MISSING');
  const aad = aadFor(credential.id, live.version, live.host);
  const dataKey = wrapper.unwrap(Buffer.from(live.wrappedKey), aad, live.keyVersion);
  try {
    const plain = open(
      dataKey,
      {
        iv: Buffer.from(live.iv),
        ciphertext: Buffer.from(live.ciphertext),
        authTag: Buffer.from(live.authTag),
      },
      aad,
    );
    const secret = new SecretValue(plain.toString('utf8'));
    plain.fill(0);
    return { authType: credential.authType, secret };
  } finally {
    dataKey.fill(0);
  }
}

/**
 * 接口测试（09 REQ-004）使用：草稿尚无发布版本，按 Agent 与草稿执行地址的主机解密。
 * 只有凭据授权给该主机时才能解密；返回值不得写入日志、测试记录或数据库其他表。
 */
export async function resolveForHost(
  db: Db,
  wrapper: KeyWrapper,
  agentId: string,
  host: string,
): Promise<{ authType: string; secret: SecretValue; credentialId: string; version: number }> {
  const credential = await db.agentCredential.findUnique({
    where: { agentId },
    include: { versions: { where: { destroyedAt: null, host } } },
  });
  const out = decryptLive(wrapper, credential);
  return { ...out, credentialId: credential!.id, version: credential!.versions[0]!.version };
}

/** 该主机当前可用的凭据版本（09：接口测试记录与之比对，凭据替换或撤销后要求重新测试）。 */
export async function liveCredentialVersion(
  db: Db,
  agentId: string,
  host: string,
): Promise<{ credentialId: string; version: number } | null> {
  const c = await db.agentCredential.findUnique({
    where: { agentId },
    include: { versions: { where: { destroyedAt: null, host }, select: { version: true } } },
  });
  if (c?.status !== 'ACTIVE' || !c.versions[0]) return null;
  return { credentialId: c.id, version: c.versions[0].version };
}
