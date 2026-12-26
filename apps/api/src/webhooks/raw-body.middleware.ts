import type { NextFunction, Request, Response } from 'express';

/** 请求上标记：原始请求体超过上限（控制器统一返回 413，错误结构与其他接口一致）。 */
export const RAW_TOO_LARGE = Symbol('webhookRawTooLarge');

/**
 * 回调路由的原始请求体读取（20 D-05）：验签必须使用原始字节，不能经过 JSON 解析再序列化。
 * 读完后 `req.body` 为 Buffer；之后的 json/urlencoded 解析器看到请求已读完会直接跳过。
 * 超过上限时不再缓存，只把剩余数据读完丢弃，并标记 RAW_TOO_LARGE。
 */
export function rawBodyMiddleware(limit: number) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const declared = Number(req.headers['content-length']);
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = Number.isFinite(declared) && declared > limit;
    let done = false;
    const finish = (err?: unknown) => {
      if (done) return;
      done = true;
      if (err) return next(err);
      (req as unknown as Record<symbol, boolean>)[RAW_TOO_LARGE] = tooLarge;
      req.body = tooLarge ? Buffer.alloc(0) : Buffer.concat(chunks, size);
      next();
    };
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) tooLarge = true;
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => finish());
    req.on('error', finish);
  };
}
