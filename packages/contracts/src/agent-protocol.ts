import { z } from 'zod';

/**
 * 平台与外部 Agent 之间的 Marketplace HTTP v1 协议契约（05 DES-001，PRD §8）。
 * 平台网关（09）按这些 Schema 校验服务方响应；示例服务与契约测试工具共用。
 */
export const PROTOCOL_VERSION = 'marketplace-http-v1';

export const INVOCATION_STATUSES = [
  'ACCEPTED',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
] as const;
export type InvocationStatus = (typeof INVOCATION_STATUSES)[number];
export const TERMINAL_INVOCATION_STATUSES: readonly InvocationStatus[] = [
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
];

export const PROTOCOL_ARTIFACT_TYPES = ['image', 'file', 'text'] as const;
/** 单次输出最多的产物数（PRD §8.2：Schema 应约束输出数组长度）。 */
export const PROTOCOL_MAX_ARTIFACTS = 20;

export interface AgentProtocolSchemaOptions {
  /**
   * 允许 http 产物/附件地址。仅用于本地受控测试模式（PRD §8 开头、09 本地测试模式），
   * 生产与公网注册必须为 false。
   */
  allowInsecureUrls?: boolean;
}

const idSchema = z.string().min(1).max(200);

/** 签名回调（20，PRD §8.6）：请求头、签名格式与限制。 */
export const WEBHOOK_HEADERS = {
  eventId: 'x-event-id',
  timestamp: 'x-timestamp',
  signature: 'x-signature',
} as const;
export const WEBHOOK_LIMITS = {
  /** 时间窗：|平台时间 − X-Timestamp| 不超过 5 分钟 */
  toleranceSeconds: 300,
  /** 请求体上限（与调用响应上限一致） */
  maxBodyBytes: 1024 * 1024,
  /** 单个流式片段的字符上限 */
  maxDeltaChars: 8192,
} as const;
/** 事件 ID：服务方生成，同一 Agent 内唯一，重复投递沿用同一 ID */
export const webhookEventIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._:-]+$/);
/** X-Signature 头：`v1=` + HMAC-SHA256 小写十六进制 */
export const WEBHOOK_SIGNATURE_PATTERN = /^v1=([0-9a-f]{64})$/;
const protocolVersionSchema = z.literal(PROTOCOL_VERSION);
const isoTimeSchema = z.iso.datetime({ offset: true });

/** 按选项构造全部协议 Schema；默认导出的常量为严格（仅 https）版本。 */
export function createAgentProtocolSchemas(opts: AgentProtocolSchemaOptions = {}) {
  const urlSchema = opts.allowInsecureUrls
    ? z.url({ protocol: /^https?$/ }).regex(/^https?:\/\//)
    : z.url({ protocol: /^https$/ }).regex(/^https:\/\//);

  const artifact = z.object({
    type: z.enum(PROTOCOL_ARTIFACT_TYPES),
    mimeType: z.string().min(1).max(200),
    url: urlSchema,
    name: z.string().min(1).max(255).optional(),
    size: z.number().int().nonnegative().optional(),
  });

  /** 平台发给服务方的附件：短期、单对象授权的读取地址（PRD §8.3）。 */
  const attachment = z.object({
    name: z.string().min(1).max(255),
    mimeType: z.string().min(1).max(200),
    url: urlSchema,
    size: z.number().int().nonnegative().optional(),
  });

  const output = z.object({
    text: z.string().max(1_000_000),
    artifacts: z.array(artifact).max(PROTOCOL_MAX_ARTIFACTS),
    /** 模拟结果标记（mock 模式，FR-02 要求明确区分）。 */
    simulated: z.boolean().optional(),
  });

  /** 服务方声明的用量，仅作观测参考（PRD §8.4）。 */
  const usage = z.looseObject({ durationMs: z.number().nonnegative().optional() });

  const error = z.object({
    code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
    message: z.string().min(1).max(1000),
    retryable: z.boolean(),
  });

  const invocationRequest = z.object({
    protocolVersion: protocolVersionSchema,
    jobId: idSchema,
    runId: idSchema,
    nodeId: idSchema,
    invocationId: idSchema,
    agentVersion: z.number().int().positive(),
    input: z.record(z.string(), z.unknown()),
    attachments: z.array(attachment).max(PROTOCOL_MAX_ARTIFACTS),
    limits: z.object({ timeoutSeconds: z.number().int().min(1).max(86_400) }),
    /** Webhook 为 P1：P0 固定为 null，用户不能借回调字段访问任意地址（PRD §8.3）。 */
    callback: z.null(),
  });

  const syncResult = z.object({
    protocolVersion: protocolVersionSchema,
    invocationId: idSchema,
    status: z.literal('SUCCEEDED'),
    output,
    usage: usage.optional(),
  });

  const asyncAccepted = z.object({
    protocolVersion: protocolVersionSchema,
    invocationId: idSchema,
    externalTaskId: idSchema,
    status: z.literal('ACCEPTED'),
    pollAfterMs: z.number().int().min(0).max(3_600_000).optional(),
  });

  /** 失败结构（PRD §8.7）。认证或请求解析失败时尚无 invocationId，允许为 null。 */
  const failure = z.object({
    protocolVersion: protocolVersionSchema.optional(),
    invocationId: idSchema.nullable(),
    externalTaskId: idSchema.optional(),
    status: z.literal('FAILED'),
    error,
  });

  const statusBase = {
    protocolVersion: protocolVersionSchema,
    invocationId: idSchema,
    externalTaskId: idSchema,
    updatedAt: isoTimeSchema,
  };
  /** 状态查询：按状态判别，未知状态拒绝；终态复用同步 output / error 结构（PRD §8.5）。 */
  const taskStatus = z.discriminatedUnion('status', [
    z.object({ ...statusBase, status: z.enum(['ACCEPTED', 'RUNNING']) }),
    z.object({ ...statusBase, status: z.literal('SUCCEEDED'), output, usage: usage.optional() }),
    z.object({ ...statusBase, status: z.literal('FAILED'), error }),
    z.object({ ...statusBase, status: z.literal('CANCELLED'), error: error.optional() }),
  ]);

  /** 创建任务接口的全部合法响应体。 */
  const invocationResponse = z.union([syncResult, asyncAccepted, failure]);

  const health = z.object({ status: z.literal('ok'), protocolVersion: protocolVersionSchema });

  /**
   * 签名回调事件（20 REQ-002，PRD §8.6）：服务方 POST 到平台固定回调地址。
   * 状态事件按状态判别；`invocation.delta` 为流式片段（版本声明 streamingAllowed 时才写入事件）。
   * 终态事件只触发平台立即查询确认，其中的 output 不作为结算依据（20 D-01）。
   */
  const webhookBase = {
    protocolVersion: protocolVersionSchema.optional(),
    eventId: webhookEventIdSchema,
    invocationId: idSchema,
    externalTaskId: idSchema,
    sequence: z.number().int().min(0).max(2_147_483_647),
  };
  const webhookEvent = z.discriminatedUnion('type', [
    z.object({
      ...webhookBase,
      type: z.literal('invocation.running'),
      status: z.enum(['ACCEPTED', 'RUNNING']),
    }),
    z.object({
      ...webhookBase,
      type: z.literal('invocation.succeeded'),
      status: z.literal('SUCCEEDED'),
      output,
      usage: usage.optional(),
    }),
    z.object({
      ...webhookBase,
      type: z.literal('invocation.failed'),
      status: z.literal('FAILED'),
      error,
    }),
    z.object({
      ...webhookBase,
      type: z.literal('invocation.cancelled'),
      status: z.literal('CANCELLED'),
      error: error.optional(),
    }),
    z.object({
      ...webhookBase,
      type: z.literal('invocation.delta'),
      status: z.literal('RUNNING'),
      delta: z.object({ text: z.string().min(1).max(WEBHOOK_LIMITS.maxDeltaChars) }),
    }),
  ]);

  const legacyMessagesRequest = z.object({
    messages: z
      .array(
        z.object({
          role: z.enum(['system', 'user', 'assistant']),
          content: z.string().min(1).max(20_000),
        }),
      )
      .min(1)
      .max(50),
  });
  const legacyMessagesResponse = z.object({ text: z.string().max(1_000_000) });

  return {
    artifact,
    attachment,
    output,
    usage,
    error,
    invocationRequest,
    syncResult,
    asyncAccepted,
    failure,
    taskStatus,
    invocationResponse,
    health,
    legacyMessagesRequest,
    legacyMessagesResponse,
    webhookEvent,
  };
}

export const agentProtocolSchemas = createAgentProtocolSchemas();
export const {
  artifact: protocolArtifactSchema,
  attachment: protocolAttachmentSchema,
  output: protocolOutputSchema,
  error: protocolErrorSchema,
  invocationRequest: invocationRequestSchema,
  syncResult: syncResultSchema,
  asyncAccepted: asyncAcceptedSchema,
  failure: protocolFailureSchema,
  taskStatus: taskStatusSchema,
  invocationResponse: invocationResponseSchema,
  health: healthSchema,
  legacyMessagesRequest: legacyMessagesRequestSchema,
  legacyMessagesResponse: legacyMessagesResponseSchema,
  webhookEvent: webhookEventSchema,
} = agentProtocolSchemas;

export type ProtocolArtifact = z.infer<typeof protocolArtifactSchema>;
export type ProtocolAttachment = z.infer<typeof protocolAttachmentSchema>;
export type ProtocolOutput = z.infer<typeof protocolOutputSchema>;
export type ProtocolError = z.infer<typeof protocolErrorSchema>;
export type InvocationRequest = z.infer<typeof invocationRequestSchema>;
export type SyncResult = z.infer<typeof syncResultSchema>;
export type AsyncAccepted = z.infer<typeof asyncAcceptedSchema>;
export type ProtocolFailure = z.infer<typeof protocolFailureSchema>;
export type TaskStatus = z.infer<typeof taskStatusSchema>;
export type LegacyMessagesRequest = z.infer<typeof legacyMessagesRequestSchema>;
export type LegacyMessagesResponse = z.infer<typeof legacyMessagesResponseSchema>;
export type WebhookEvent = z.infer<typeof webhookEventSchema>;
export type WebhookEventType = WebhookEvent['type'];

/** PRD §8 中的示例（地址为占位）。单元测试保证它们都能通过对应 Schema。 */
export const PROTOCOL_EXAMPLES = {
  health: { status: 'ok', protocolVersion: PROTOCOL_VERSION },
  invocationRequest: {
    protocolVersion: PROTOCOL_VERSION,
    jobId: 'job_001',
    runId: 'run_001',
    nodeId: 'image',
    invocationId: 'inv_001',
    agentVersion: 1,
    input: { prompt: '生成一张暖色调卡通小猫图片', style: 'cartoon' },
    attachments: [],
    limits: { timeoutSeconds: 120 },
    callback: null,
  },
  syncResult: {
    protocolVersion: PROTOCOL_VERSION,
    invocationId: 'inv_001',
    status: 'SUCCEEDED',
    output: {
      text: '已生成图片',
      artifacts: [
        {
          type: 'image',
          mimeType: 'image/png',
          url: 'https://agent.example.com/artifacts/cat.png',
        },
      ],
    },
    usage: { durationMs: 8500 },
  },
  asyncAccepted: {
    protocolVersion: PROTOCOL_VERSION,
    invocationId: 'inv_001',
    externalTaskId: 'remote_001',
    status: 'ACCEPTED',
    pollAfterMs: 3000,
  },
  taskStatusRunning: {
    protocolVersion: PROTOCOL_VERSION,
    invocationId: 'inv_001',
    externalTaskId: 'remote_001',
    status: 'RUNNING',
    updatedAt: '2026-12-19T18:00:00Z',
  },
  failure: {
    invocationId: 'inv_001',
    status: 'FAILED',
    error: { code: 'MODEL_UNAVAILABLE', message: '服务暂时不可用', retryable: true },
  },
  legacyMessagesRequest: { messages: [{ role: 'user', content: '生成卡通小猫图片' }] },
  legacyMessagesResponse: { text: '图片生成完成' },
} as const;

/** JSON Schema 导出清单：文件名 → Schema（05 REQ-001.05）。 */
export const AGENT_PROTOCOL_JSON_SCHEMAS = {
  'health.schema.json': healthSchema,
  'invocation-request.schema.json': invocationRequestSchema,
  'sync-result.schema.json': syncResultSchema,
  'async-accepted.schema.json': asyncAcceptedSchema,
  'task-status.schema.json': taskStatusSchema,
  'failure.schema.json': protocolFailureSchema,
  'artifact.schema.json': protocolArtifactSchema,
  'legacy-messages-request.schema.json': legacyMessagesRequestSchema,
  'legacy-messages-response.schema.json': legacyMessagesResponseSchema,
  'webhook-event.schema.json': webhookEventSchema,
} as const;

/** 生成 JSON Schema（输入视角）。不允许出现非本地 `$ref`。 */
export function toProtocolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { io: 'input', unrepresentable: 'throw' }) as Record<
    string,
    unknown
  >;
}
