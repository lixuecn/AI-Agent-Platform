import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  Logger,
  type NestInterceptor,
  SetMetadata,
  UseInterceptors,
  applyDecorators,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { Redis } from 'ioredis';
import { type Observable, catchError, from, mergeMap, throwError } from 'rxjs';
import { ADMIN_PERMISSIONS, type AdminPermission, type Role } from '@agent-studio/contracts';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { Roles } from '../auth/decorators.js';
import { AppException } from '../common/errors/app-exception.js';

const ADMIN_ACTION = 'admin:action';

interface AdminActionMeta {
  action: string;
  resourceType: string;
  /** 资源 ID 所在的路由参数或请求体字段 */
  resourceFrom?: { param?: string; body?: string };
  /** 理由所在的请求体字段（默认 reason；审核接口的审核意见为 note） */
  reasonField?: string;
  /** 敏感读取：读取前写审计 */
  read?: boolean;
}

/**
 * 审计请求摘要的字段白名单（CR I-04）：只记资源 ID、金额、决策、业务键等结构化字段，字符串截断；
 * 理由单独记录，证据等长文本由领域审计负责；请求中多余的正文、凭据字段即使校验失败也不会进入审计。
 */
const BODY_FIELDS = new Set([
  'userId',
  'developerId',
  'ledgerId',
  'delta',
  'businessKey',
  'resolution',
  'externalTaskId',
  'action',
  'decision',
  'kind',
  'key',
  'draftRevision',
  'reviewRound',
  // 06 开发者申请审核的版本号（R2-A01）
  'revision',
]);
const QUERY_FIELDS = new Set([
  'userId',
  'developerId',
  'actorId',
  'agentId',
  'jobId',
  'runId',
  'invocationId',
  'action',
  'resourceType',
  'resourceId',
  'status',
  'kind',
  'role',
  'q',
  'from',
  'to',
  'since',
  'page',
  'pageSize',
  'limit',
  'cursor',
]);
const MAX_FIELD = 200;

function pick(src: unknown, allow: Set<string>): Record<string, string | number | boolean> {
  if (!src || typeof src !== 'object') return {};
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
    if (!allow.has(k)) continue;
    if (typeof v === 'string') out[k] = v.slice(0, MAX_FIELD);
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return out;
}

export function metaOf(reflector: Reflector, context: ExecutionContext) {
  return reflector.get<AdminActionMeta | undefined>(ADMIN_ACTION, context.getHandler());
}

function resourceIdOf(meta: AdminActionMeta, req: Request): string | null {
  const params = (req.params ?? {}) as Record<string, string>;
  const body = (req.body ?? {}) as Record<string, unknown>;
  // 路由参数在守卫阶段尚未经过格式校验（越权审计），统一截断（第 2 轮 R2-I03）
  const id =
    (meta.resourceFrom?.param && params[meta.resourceFrom.param]) ||
    (meta.resourceFrom?.body && typeof body[meta.resourceFrom.body] === 'string'
      ? (body[meta.resourceFrom.body] as string)
      : undefined) ||
    params.id ||
    null;
  return id ? String(id).slice(0, MAX_FIELD) : null;
}

/** 写操作审计元数据：理由、请求摘要（白名单）、结果 */
function writeEntry(meta: AdminActionMeta, req: Request & { user?: AuthUser }, result: string) {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const reasonRaw = body[meta.reasonField ?? 'reason'];
  return {
    actorId: req.user!.id,
    action: `admin.${meta.action}`,
    resourceType: meta.resourceType,
    resourceId: resourceIdOf(meta, req),
    metadata: {
      reason: typeof reasonRaw === 'string' ? reasonRaw.trim().slice(0, 500) : null,
      request: pick(body, BODY_FIELDS),
      result,
    },
  };
}

/** 同一操作者同一管理动作的越权尝试，在此窗口内只写首条审计，其余计数（第 2 轮 R2-I03） */
export const FORBIDDEN_AUDIT_WINDOW_SEC = 60;
const forbiddenLogger = new Logger('AdminForbiddenAudit');
const FORBIDDEN_SCRIPT = `
if redis.call('SET', KEYS[1], '0', 'EX', ARGV[1], 'NX') then return 0 end
return redis.call('INCR', KEYS[1])`;

/**
 * 越权的管理写操作也要留痕（CR I-02）：RolesGuard 在拦截器之前拒绝，由守卫调用这里写 FORBIDDEN 结果。
 * 未登录（401）没有操作者，不记录；敏感读取被拒不涉及数据读取，同样记录以便发现越权尝试。
 * 防止普通用户借 403 持续写库（R2-I03）：按“操作者 + 动作”在窗口内只写首条审计（元数据注明窗口），
 * 窗口内的后续尝试只累计次数并在日志中告警；Redis 不可用时照常写审计（宁多记不漏记）。
 */
export async function recordForbidden(
  reflector: Reflector,
  audit: AuditService,
  redis: Pick<Redis, 'eval'>,
  context: ExecutionContext,
): Promise<void> {
  const meta = metaOf(reflector, context);
  const req = context.switchToHttp().getRequest<Request & { user?: AuthUser }>();
  if (!meta || !req.user) return;
  const key = `admin:forbidden:${req.user.id}:${meta.action}`;
  try {
    // 同一个键原子完成“开窗或计数”（第 3 轮 R3-I01）：首次 SET NX EX 返回 0 → 写审计；
    // 窗口内再次越权 INCR（保留原过期时间）返回重复次数，窗口结束键过期，计数与审计窗口一致
    const n = Number(await redis.eval(FORBIDDEN_SCRIPT, 1, key, FORBIDDEN_AUDIT_WINDOW_SEC));
    if (n > 0) {
      forbiddenLogger.warn(
        { actorId: req.user.id, action: meta.action, repeats: n },
        '管理接口越权尝试（窗口内重复，未逐条写审计）',
      );
      return;
    }
  } catch (e) {
    forbiddenLogger.warn({ err: e }, '越权审计限流不可用，照常写审计');
  }
  const entry = meta.read
    ? {
        actorId: req.user.id,
        action: `admin.read.${meta.action}`,
        resourceType: meta.resourceType,
        resourceId: resourceIdOf(meta, req),
        metadata: {
          query: pick(req.query, QUERY_FIELDS),
          result: 'FORBIDDEN',
          windowSec: FORBIDDEN_AUDIT_WINDOW_SEC,
        },
      }
    : writeEntry(meta, req, 'FORBIDDEN');
  if (!meta.read) entry.metadata = { ...entry.metadata, windowSec: FORBIDDEN_AUDIT_WINDOW_SEC };
  await audit.record(entry);
}

/**
 * 18 管理接口（DES-001）：按权限矩阵限定角色；写操作在处理完成后（成功或失败）写一条 `admin.<动作>` 审计
 * （操作者、资源、请求 ID、理由、脱敏后的请求摘要、结果）；敏感读取写 `admin.read.<动作>`。
 */
export const AdminAction = (
  permission: AdminPermission,
  action: string,
  resourceType: string,
  opts: Omit<AdminActionMeta, 'action' | 'resourceType'> = {},
) =>
  applyDecorators(
    Roles(...(ADMIN_PERMISSIONS[permission] as readonly Role[])),
    SetMetadata(ADMIN_ACTION, { action, resourceType, ...opts } satisfies AdminActionMeta),
    UseInterceptors(AdminAuditInterceptor),
  );

/** 只限定角色、不写审计的管理读取接口（列表等非敏感读取） */
export const AdminRead = (permission: AdminPermission) =>
  Roles(...(ADMIN_PERMISSIONS[permission] as readonly Role[]));

@Injectable()
export class AdminAuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
  ) {}

  private readonly logger = new Logger(AdminAuditInterceptor.name);

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const meta = metaOf(this.reflector, context);
    const req = context.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    if (!meta || !req.user) return next.handle();

    if (meta.read) {
      await this.audit.record({
        actorId: req.user.id,
        action: `admin.read.${meta.action}`,
        resourceType: meta.resourceType,
        resourceId: resourceIdOf(meta, req),
        metadata: { query: pick(req.query, QUERY_FIELDS) },
      });
      return next.handle();
    }

    const write = (result: string) => this.audit.record(writeEntry(meta, req, result));
    // 业务异常与审计写入异常分开（CR I-03）：业务已提交后审计写入失败只记日志，不把已生效的操作报告为失败；
    // 业务成功事实与关键理由由领域服务在同一事务内的审计保存
    return next.handle().pipe(
      catchError((err: unknown) =>
        from(
          write(errorCodeOf(err)).catch((e: unknown) =>
            this.logger.error({ err: e }, '管理操作失败结果审计写入失败'),
          ),
        ).pipe(mergeMap(() => throwError(() => err))),
      ),
      mergeMap((value) =>
        from(
          write(isReplay(value) ? 'REPLAYED' : 'SUCCEEDED')
            .catch((e: unknown) => this.logger.error({ err: e }, '管理操作成功结果审计写入失败'))
            .then(() => value),
        ),
      ),
    );
  }
}

/** 幂等重放（同一业务键再次提交，未改变状态）单独标记（CR A-01） */
function isReplay(value: unknown): boolean {
  return (
    !!value && typeof value === 'object' && (value as { replayed?: unknown }).replayed === true
  );
}

/** 结果记业务错误码：AppException、领域错误（积分、验收/核对的 code）、Nest HTTP 异常（状态码） */
function errorCodeOf(err: unknown): string {
  const e = err as { code?: unknown; getStatus?: () => number };
  if (err instanceof AppException) return String(err.code);
  if (typeof e?.code === 'string') return e.code;
  if (typeof e?.getStatus === 'function') return `HTTP_${e.getStatus()}`;
  return 'INTERNAL_ERROR';
}
