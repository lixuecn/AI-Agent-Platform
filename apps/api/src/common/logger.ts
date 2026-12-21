import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Params } from 'nestjs-pino';
import { REDACTED, SENSITIVE_KEYS } from './redact.js';
import { resolveRequestId } from './request-id.js';

/** 脱敏路径（01 REQ-002.05）：请求头与任意一层、两层嵌套中的敏感字段。 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  // 重置密码页地址带令牌，同源请求的 Referer 会携带它
  'req.headers.referer',
  'res.headers["set-cookie"]',
  ...SENSITIVE_KEYS.flatMap((k) => [k, `*.${k}`, `*.*.${k}`]),
];

/** 附件签名读取地址的签名就是访问凭据：访问日志只保留路径与过期时间（13 CR）。 */
export function scrubUrl(url: unknown): unknown {
  return typeof url === 'string' ? url.replace(/([?&]sig=)[^&#]*/gi, `$1${REDACTED}`) : url;
}

export function createLoggerParams(level: string, pretty: boolean): Params {
  return {
    pinoHttp: {
      level,
      redact: { paths: [...REDACT_PATHS, 'req.query.sig'], censor: REDACTED },
      serializers: {
        req: (req: { url?: unknown }) => {
          req.url = scrubUrl(req.url);
          return req;
        },
      },
      genReqId: (req: IncomingMessage, res: ServerResponse) => {
        const id = resolveRequestId(req.headers['x-request-id']);
        res.setHeader('X-Request-Id', id);
        return id;
      },
      customProps: (req: IncomingMessage) => ({
        requestId: (req as IncomingMessage & { id?: string }).id,
      }),
      transport: pretty ? { target: 'pino-pretty', options: { singleLine: true } } : undefined,
      autoLogging: { ignore: (req: IncomingMessage) => req.url === '/api/v1/health' },
    },
  };
}
