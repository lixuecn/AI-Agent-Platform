import type { Readable } from 'node:stream';
import { Inject, Injectable } from '@nestjs/common';
import {
  type ArtifactListView,
  artifactPreviewKind,
  type ArtifactView,
  ErrorCode,
  type StorageDriver,
} from '@agent-studio/contracts';
import { AppException } from '../common/errors/app-exception.js';
import { PrismaService } from '../infra/prisma.service.js';
import { STORAGE } from '../storage/storage.module.js';

const notFound = () => new AppException(ErrorCode.NOT_FOUND, '资源不存在');

interface ArtifactRow {
  id: string;
  runId: string;
  name: string;
  mimeType: string | null;
  size: number | null;
  sha256: string | null;
  width: number | null;
  height: number | null;
  createdAt: Date;
  ingestedAt: Date | null;
  nodeRun: { nodeKey: string };
}

/** 授权视图：只含已入库产物的元数据，不含来源地址与存储键。 */
export function artifactView(a: ArtifactRow): ArtifactView {
  return {
    id: a.id,
    runId: a.runId,
    nodeKey: a.nodeRun.nodeKey,
    name: a.name,
    mimeType: a.mimeType!,
    size: a.size!,
    sha256: a.sha256!,
    width: a.width,
    height: a.height,
    preview: artifactPreviewKind(a.mimeType!, a.size!),
    createdAt: (a.ingestedAt ?? a.createdAt).toISOString(),
  };
}

export const ARTIFACT_VIEW_SELECT = {
  id: true,
  runId: true,
  name: true,
  mimeType: true,
  size: true,
  sha256: true,
  width: true,
  height: true,
  createdAt: true,
  ingestedAt: true,
  nodeRun: { select: { nodeKey: true } },
} as const;

/** 14 DES-004：产物列表与下载（只对任务 owner，只交付 CLEAN 产物）。 */
@Injectable()
export class ArtifactsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE) private readonly storage: StorageDriver,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  async list(userId: string, runId: string): Promise<ArtifactListView> {
    const run = await this.db.run.findUnique({
      where: { id: runId },
      select: { job: { select: { ownerId: true } } },
    });
    if (!run || run.job.ownerId !== userId) throw notFound();
    const rows = await this.db.artifact.findMany({
      where: { runId, scanStatus: 'CLEAN' },
      orderBy: [{ nodeRunId: 'asc' }, { ordinal: 'asc' }],
      select: ARTIFACT_VIEW_SELECT,
    });
    return { items: rows.map(artifactView) };
  }

  /** 读取产物：非 owner 或未入库 404；对象已不在存储中 410。 */
  async open(
    userId: string,
    id: string,
  ): Promise<{ name: string; mimeType: string; size: number; stream: Readable }> {
    const a = await this.db.artifact.findUnique({
      where: { id },
      select: {
        ownerId: true,
        scanStatus: true,
        storageKey: true,
        name: true,
        mimeType: true,
        size: true,
      },
    });
    if (!a || a.ownerId !== userId || a.scanStatus !== 'CLEAN' || !a.storageKey) throw notFound();
    let stream: Readable;
    try {
      stream = await this.storage.get(a.storageKey);
    } catch (e) {
      // 对象缺失 410；其余存储故障 503（CR S-02）
      if ((e as { code?: string }).code === 'NOT_FOUND')
        throw new AppException(ErrorCode.ARTIFACT_GONE, '产物文件已不存在');
      throw new AppException(ErrorCode.STORAGE_UNAVAILABLE, '存储暂时不可用，请稍后重试');
    }
    return { name: a.name, mimeType: a.mimeType!, size: a.size!, stream };
  }
}
