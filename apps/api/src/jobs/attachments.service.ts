import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { TextDecoder } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import { fileTypeFromBuffer } from 'file-type';
import {
  attachmentUrlKey,
  generateKey,
  verifyAttachmentSignature,
} from '@agent-studio/agent-runtime';
import {
  ATTACHMENT_TYPES,
  type AttachmentView,
  ErrorCode,
  JOB_LIMITS,
  type StorageDriver,
} from '@agent-studio/contracts';
import { AppException } from '../common/errors/app-exception.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { STORAGE } from '../storage/storage.module.js';
import { attachmentView } from './jobs-query.service.js';

type Ext = keyof typeof ATTACHMENT_TYPES;
const BINARY: Partial<Record<Ext, string>> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
};

const badFile = (m: string) => new AppException(ErrorCode.INVALID_FILE, m);

/** 扩展名 → 白名单类型（jpeg 视同 jpg）。 */
function extOf(filename: string): Ext | null {
  const m = /\.([A-Za-z0-9]+)$/.exec(filename);
  const e = m?.[1]!.toLowerCase();
  const ext = e === 'jpeg' ? 'jpg' : e;
  return ext && ext in ATTACHMENT_TYPES ? (ext as Ext) : null;
}

/** 文件名只保留安全字符，长度 ≤ 120。 */
function safeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'file';
  const cleaned = [...base]
    .map((c) => (c.charCodeAt(0) < 0x20 || c === '\u007f' || '"<>|*?:'.includes(c) ? '_' : c))
    .join('');
  return cleaned.slice(-120) || 'file';
}

/**
 * 任务附件（13 REQ-003）：白名单 + 魔数校验，单文件 ≤ 10 MB，归属上传者。
 * 外部 Agent 只能通过单对象、短期签名地址读取（Worker 签发，这里校验）。
 */
@Injectable()
export class AttachmentsService {
  private readonly urlKey: Buffer | null;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE) private readonly storage: StorageDriver,
    @Inject(ENV) env: Env,
  ) {
    this.urlKey = env.CREDENTIALS_MASTER_KEY ? attachmentUrlKey(env.CREDENTIALS_MASTER_KEY) : null;
  }

  async upload(
    ownerId: string,
    file: { buffer: Buffer; originalname: string } | undefined,
  ): Promise<AttachmentView> {
    if (!file || file.buffer.length === 0) throw badFile('请选择文件');
    if (file.buffer.length > JOB_LIMITS.attachmentMaxBytes) throw badFile('附件不能超过 10 MB');
    // multer 按 latin1 解析文件名，还原为 UTF-8
    const filename = safeName(Buffer.from(file.originalname, 'latin1').toString('utf8'));
    const ext = extOf(filename);
    if (!ext) throw badFile('仅支持 txt、md、csv、json、pdf、png、jpg、webp 文件');
    const sniffed = await fileTypeFromBuffer(file.buffer);
    const binary = BINARY[ext];
    if (binary) {
      if (sniffed?.mime !== binary) throw badFile('文件内容与扩展名不符');
    } else {
      // 文本类：不得是已知二进制格式，必须是合法 UTF-8 且不含 NUL；json 必须能解析
      if (sniffed) throw badFile('文件内容与扩展名不符');
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(file.buffer);
      } catch {
        throw badFile('文本文件必须是 UTF-8 编码');
      }
      if (text.includes('\u0000')) throw badFile('文件内容与扩展名不符');
      if (ext === 'json') {
        try {
          JSON.parse(text);
        } catch {
          throw badFile('JSON 文件格式不正确');
        }
      }
    }
    const contentType = ATTACHMENT_TYPES[ext];
    const key = generateKey('attachments');
    await this.storage.put(key, file.buffer, { contentType, size: file.buffer.length });
    const row = await this.prisma.client.attachment.create({
      data: {
        ownerId,
        storageKey: key,
        filename,
        contentType,
        size: file.buffer.length,
        sha256: createHash('sha256').update(file.buffer).digest('hex'),
      },
    });
    return attachmentView(row);
  }

  /** 签名读取：签名无效或过期一律 404（不区分原因，不泄露对象是否存在）。 */
  async readSigned(
    id: string,
    exp: unknown,
    sig: unknown,
  ): Promise<{ stream: Readable; contentType: string; filename: string; size: number }> {
    const notFound = new AppException(ErrorCode.NOT_FOUND, '附件不存在或链接已过期');
    if (
      !this.urlKey ||
      !verifyAttachmentSignature(this.urlKey, id, exp, sig, JOB_LIMITS.attachmentUrlTtlMs)
    )
      throw notFound;
    const row = await this.prisma.client.attachment.findUnique({ where: { id } });
    // 只有已被任务受理（用户确认外发）的附件才能经签名地址读取
    if (!row?.jobId) throw notFound;
    const stream = await this.storage.get(row.storageKey).catch(() => {
      throw notFound;
    });
    return { stream, contentType: row.contentType, filename: row.filename, size: row.size };
  }
}
