import { z } from 'zod';
import {
  RUN_EVENT_TYPES,
  runEventPayloadSchema,
  type RunEventPayload,
  type RunEventType,
  type RunStatus,
} from './jobs';

/**
 * 14 实时事件与成果交付：产物限制、产物视图、SSE 事件结构（PRD §11.3）与保留规则。
 */

export const ARTIFACT_LIMITS = {
  /** 每次调用的产物数量上限（REQ-001.02；待确认项 3） */
  maxPerInvocation: 10,
  /** 单个产物大小上限（与 09 MAX_ARTIFACT_BYTES 一致） */
  maxBytes: 20 * 1024 * 1024,
  /** 网络类下载失败的尝试上限（含首次，REQ-001.03） */
  maxDownloadAttempts: 3,
  /** 页面内文本预览上限（REQ-005.03） */
  previewMaxBytes: 1024 * 1024,
} as const;

export const ARTIFACT_SCAN_STATUSES = ['PENDING', 'CLEAN', 'REJECTED'] as const;
export type ArtifactScanStatus = (typeof ARTIFACT_SCAN_STATUSES)[number];

/** 入库拒绝原因码（09 downloadArtifact 的拒绝码 + 数量超限 + 节点已结束）。 */
export type ArtifactRejectReason =
  | 'TYPE_NOT_ALLOWED'
  | 'DOWNLOAD_FAILED'
  | 'TOO_LARGE'
  | 'CONTENT_MISMATCH'
  | 'DECODE_FAILED'
  | 'TOO_MANY_ARTIFACTS'
  | 'NODE_CLOSED';

/** 页面预览方式：图片、Markdown、纯文本类（文本/JSON/CSV/代码）、只能下载。 */
export type ArtifactPreviewKind = 'image' | 'markdown' | 'text' | 'none';

const TEXT_PREVIEW = new Set(['text/plain', 'text/csv', 'application/json']);
const IMAGE_PREVIEW = new Set(['image/png', 'image/jpeg', 'image/webp']);

export function artifactPreviewKind(mimeType: string, size: number): ArtifactPreviewKind {
  if (IMAGE_PREVIEW.has(mimeType)) return 'image';
  if (size > ARTIFACT_LIMITS.previewMaxBytes) return 'none';
  if (mimeType === 'text/markdown') return 'markdown';
  if (TEXT_PREVIEW.has(mimeType)) return 'text';
  return 'none';
}

/** 已入库（CLEAN）产物的授权视图：不含来源地址与存储键。 */
export interface ArtifactView {
  id: string;
  runId: string;
  nodeKey: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  width: number | null;
  height: number | null;
  preview: ArtifactPreviewKind;
  createdAt: string;
}

export interface ArtifactListView {
  items: ArtifactView[];
}

// ───────────── SSE（REQ-002，PRD §11.3） ─────────────

export const SSE_LIMITS = {
  heartbeatMs: 15_000,
  /** 每个用户同时打开的事件流上限 */
  maxConnectionsPerUser: 10,
  /** 单次从数据库读取的事件条数 */
  batchSize: 200,
  /** 通知丢失时的兜底补拉间隔 */
  fallbackPollMs: 5_000,
} as const;

/** 运行事件保留天数（REQ-006，PRD §10.2 初始建议）：只清理终态超过该天数的 Run。 */
export const RUN_EVENT_RETENTION_DAYS = 30;

/** Run 终态：推送终态事件后关闭事件流。UNKNOWN_OUTCOME 待核对，不是终态。 */
export const RUN_TERMINAL_STATUSES: readonly RunStatus[] = ['SUCCEEDED', 'FAILED', 'CANCELLED'];

/** 推送终态后关闭流的事件类型。 */
export const RUN_TERMINAL_EVENTS: readonly RunEventType[] = [
  'run.succeeded',
  'run.failed',
  'run.cancelled',
];

/** 请求的序号早于保留窗口（事件已清理）：客户端应重新获取快照，再按 lastSeq 订阅。 */
export const SNAPSHOT_REQUIRED_EVENT = 'snapshot.required';

/**
 * SSE 各事件的 data 结构（导出为 infra/docs/events.schema.json，19 CR B-I04）：
 * 运行事件（id 为序号，event 为空）与控制事件 snapshot.required（event 名即类型，data 为 runId 与已送达的序号）。
 */
export const runStreamEventSchema = z
  .object({
    eventId: z.string(),
    sequence: z.number().int(),
    type: z.enum(RUN_EVENT_TYPES),
    jobId: z.string(),
    runId: z.string(),
    nodeId: z.string().nullable(),
    timestamp: z.iso.datetime(),
    data: runEventPayloadSchema.omit({ nodeId: true }),
  })
  .meta({ title: 'RunStreamEvent', description: 'SSE 运行事件（id: 序号，无 event 字段）' });
export const snapshotRequiredEventSchema = z
  .object({ runId: z.string(), after: z.number().int().min(0) })
  .strict()
  .meta({
    title: SNAPSHOT_REQUIRED_EVENT,
    description:
      'SSE 控制事件（event: snapshot.required）：重新获取快照后按 lastSeq 订阅，随后服务端关闭连接',
  });
export const runStreamSchemas = z.union([runStreamEventSchema, snapshotRequiredEventSchema]);

/** SSE data 结构（PRD §11.3）：只含授权摘要，nodeId 从载荷提升到顶层。 */
export interface RunStreamEvent {
  eventId: string;
  sequence: number;
  type: RunEventType;
  jobId: string;
  runId: string;
  nodeId: string | null;
  timestamp: string;
  data: Omit<RunEventPayload, 'nodeId'>;
}

export function toRunStreamEvent(
  run: { id: string; jobId: string },
  e: { seq: number; type: string; payload: unknown; createdAt: Date | string },
): RunStreamEvent {
  const { nodeId, ...data } = (e.payload ?? {}) as RunEventPayload;
  return {
    eventId: `${run.id}-${e.seq}`,
    sequence: e.seq,
    type: e.type as RunEventType,
    jobId: run.jobId,
    runId: run.id,
    nodeId: nodeId ?? null,
    timestamp: typeof e.createdAt === 'string' ? e.createdAt : e.createdAt.toISOString(),
    data,
  };
}
