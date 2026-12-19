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

export function createLoggerParams(level: string, pretty: boolean): Params {
  return {
    pinoHttp: {
      level,
      redact: { paths: REDACT_PATHS, censor: REDACTED },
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
