import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

interface RequestContext {
  req: Request & { id?: unknown };
}

const storage = new AsyncLocalStorage<RequestContext>();

/** 当前请求的 requestId（审计日志等服务层代码使用，无需层层传参）。 */
export function currentRequestId(): string | undefined {
  const id = storage.getStore()?.req.id;
  return id === undefined || id === null ? undefined : String(id);
}

/**
 * 把当前请求放入 AsyncLocalStorage。保存请求对象而不是 ID：
 * 本中间件可能先于 pino 中间件执行，读取时 req.id 已由 pino 分配。
 */
@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  use(req: Request, _res: Response, next: NextFunction): void {
    storage.run({ req }, next);
  }
}
