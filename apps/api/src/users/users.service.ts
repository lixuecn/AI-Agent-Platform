import { Inject, Injectable, Logger } from '@nestjs/common';
import { fileTypeFromBuffer } from 'file-type';
import type { User } from '@agent-studio/database';
import {
  AVATAR_MAX_BYTES,
  AVATAR_MIME_TYPES,
  ErrorCode,
  type StorageDriver,
} from '@agent-studio/contracts';
import { generateKey, StorageError } from '@agent-studio/agent-runtime';
import { AppException } from '../common/errors/app-exception.js';
import { PrismaService } from '../infra/prisma.service.js';
import { STORAGE } from '../storage/storage.module.js';

/** 存储错误映射：只有对象缺失才是 404，存储故障是 503，便于客户端区分临时故障。 */
function mapStorageError(err: unknown, notFoundMessage: string): AppException {
  if (err instanceof StorageError && err.code === 'NOT_FOUND')
    return new AppException(ErrorCode.NOT_FOUND, notFoundMessage);
  return new AppException(ErrorCode.STORAGE_UNAVAILABLE, '文件存储暂不可用，请稍后重试');
}

/** 个人资料与头像（02 DES-004）。 */
@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE) private readonly storage: StorageDriver,
  ) {}

  findById(id: string): Promise<User | null> {
    return this.prisma.client.user.findUnique({ where: { id } });
  }

  updateNickname(id: string, nickname: string): Promise<User> {
    return this.prisma.client.user.update({ where: { id }, data: { nickname } });
  }

  /** 按文件头（魔数）判断真实类型，只接受 PNG/JPEG/WebP 且不超过 2 MB。 */
  async updateAvatar(id: string, buffer: Buffer | undefined): Promise<User> {
    if (!buffer || buffer.length === 0)
      throw new AppException(ErrorCode.INVALID_FILE, '请选择头像图片');
    if (buffer.length > AVATAR_MAX_BYTES)
      throw new AppException(ErrorCode.INVALID_FILE, '头像不能超过 2 MB');
    const type = await fileTypeFromBuffer(buffer);
    if (!type || !(AVATAR_MIME_TYPES as readonly string[]).includes(type.mime)) {
      throw new AppException(ErrorCode.INVALID_FILE, '仅支持 PNG、JPEG、WebP 格式的图片');
    }
    const key = generateKey('avatars');
    await this.storage
      .put(key, buffer, { contentType: type.mime, size: buffer.length })
      .catch((err: unknown) => {
        throw mapStorageError(err, '头像不存在');
      });
    const before = await this.prisma.client.user.findUniqueOrThrow({
      where: { id },
      select: { avatarKey: true },
    });
    const user = await this.prisma.client.user.update({ where: { id }, data: { avatarKey: key } });
    if (before.avatarKey) {
      await this.storage
        .delete(before.avatarKey)
        .catch((err: Error) => this.logger.warn(`old avatar cleanup failed: ${err.message}`));
    }
    return user;
  }

  /** 读取头像：返回内容与类型；用户不存在或没有头像时 404。 */
  async readAvatar(id: string) {
    const user = await this.prisma.client.user.findUnique({
      where: { id },
      select: { avatarKey: true },
    });
    if (!user?.avatarKey) throw new AppException(ErrorCode.NOT_FOUND, '头像不存在');
    const stream = await this.storage.get(user.avatarKey).catch((err: unknown) => {
      throw mapStorageError(err, '头像不存在');
    });
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
    const buffer = Buffer.concat(chunks);
    const type = await fileTypeFromBuffer(buffer);
    return { buffer, mime: type?.mime ?? 'application/octet-stream' };
  }
}
