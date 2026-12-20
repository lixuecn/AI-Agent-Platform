import { z } from 'zod';
import { ToolError, ToolErrorCode } from '../errors';
import { defineTool } from '../types';

export interface PublicAgentSummary {
  id: string;
  name: string;
  description: string;
  tags: string[];
}

export interface JobSummary {
  id: string;
  title: string;
  status: string;
  createdAt: string;
}

/** 只读业务查询端口：所有查询以运行用户身份执行并做归属校验。真实实现由 07 接入。 */
export interface PlatformQueryPort {
  listPublicAgents(q: {
    tag?: string;
    keyword?: string;
    limit: number;
  }): Promise<PublicAgentSummary[]>;
  /** 不属于该用户或不存在时返回 null。 */
  getJobSummaryForUser(userId: string, jobId: string): Promise<JobSummary | null>;
}

/** 内存实现（测试与 07 接入前使用）。 */
export class InMemoryPlatformQuery implements PlatformQueryPort {
  constructor(
    private readonly data: {
      agents?: PublicAgentSummary[];
      jobs?: (JobSummary & { userId: string })[];
    } = {},
  ) {}

  async listPublicAgents(q: { tag?: string; keyword?: string; limit: number }) {
    const kw = q.keyword?.toLowerCase();
    return (this.data.agents ?? [])
      .filter((a) => !q.tag || a.tags.includes(q.tag))
      .filter(
        (a) => !kw || a.name.toLowerCase().includes(kw) || a.description.toLowerCase().includes(kw),
      )
      .slice(0, q.limit);
  }

  async getJobSummaryForUser(userId: string, jobId: string) {
    const job = (this.data.jobs ?? []).find((j) => j.id === jobId && j.userId === userId);
    if (!job) return null;
    const { userId: _owner, ...summary } = job;
    return summary;
  }
}

/** 07 接入前的占位端口：调用时报不可用。 */
export const unavailablePlatformQuery: PlatformQueryPort = {
  listPublicAgents: () =>
    Promise.reject(new ToolError(ToolErrorCode.TOOL_EXECUTION_FAILED, '平台查询暂不可用')),
  getJobSummaryForUser: () =>
    Promise.reject(new ToolError(ToolErrorCode.TOOL_EXECUTION_FAILED, '平台查询暂不可用')),
};

const input = z.discriminatedUnion('operation', [
  z.object({
    operation: z.literal('listPublicAgents'),
    tag: z.string().trim().min(1).max(50).optional(),
    keyword: z.string().trim().min(1).max(100).optional(),
    limit: z.number().int().min(1).max(20).default(10),
  }),
  z.object({
    operation: z.literal('getMyJobSummary'),
    jobId: z.string().uuid(),
  }),
]);

const agentSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  tags: z.array(z.string()),
});

const output = z.union([
  z.object({ operation: z.literal('listPublicAgents'), agents: z.array(agentSchema) }),
  z.object({
    operation: z.literal('getMyJobSummary'),
    found: z.boolean(),
    job: z
      .object({ id: z.string(), title: z.string(), status: z.string(), createdAt: z.string() })
      .nullable(),
  }),
]);

/** platform.query（REQ-003.03）：只读的内部业务查询。 */
export function platformQueryTool(deps: { port: PlatformQueryPort }) {
  return defineTool({
    id: 'platform.query',
    version: 1,
    name: '平台查询',
    description:
      '只读查询平台数据：listPublicAgents 按标签/关键词列出公开 Agent（最多 20 个）；getMyJobSummary 查询当前用户自己的任务摘要。',
    riskLevel: 'LOW',
    timeoutMs: 10_000,
    hasSideEffects: false,
    input,
    output,
    usage: () => ({ kind: 'TOOL', provider: 'builtin', model: 'platform.query', units: 1 }),
    // 标签与关键词可能含敏感信息，只记录是否提供与长度
    summarizeArgs: (args) =>
      args.operation === 'listPublicAgents'
        ? {
            operation: args.operation,
            limit: args.limit,
            tagChars: args.tag?.length ?? 0,
            keywordChars: args.keyword?.length ?? 0,
          }
        : { operation: args.operation, jobId: args.jobId },
    async execute(args, ctx) {
      if (args.operation === 'listPublicAgents') {
        const { operation, ...q } = args;
        return { output: { operation, agents: await deps.port.listPublicAgents(q) } };
      }
      // 以运行用户身份查询：他人或不存在的任务一律“未找到”
      const job = await deps.port.getJobSummaryForUser(ctx.userId, args.jobId);
      return { output: { operation: args.operation, found: job !== null, job } };
    },
  });
}
