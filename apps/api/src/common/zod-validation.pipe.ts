import { Body, Injectable, type PipeTransform, Query } from '@nestjs/common';
import type { ZodType } from 'zod';
import { ErrorCode } from '@agent-studio/contracts';
import { AppException } from './errors/app-exception.js';

/** 按 Zod schema 校验输入（01 REQ-002.07）。 */
@Injectable()
export class ZodValidationPipe<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: ZodType<T>) {}

  transform(value: unknown): T {
    const result = this.schema.safeParse(value);
    if (!result.success) {
      throw new AppException(
        ErrorCode.VALIDATION_FAILED,
        '请求参数不合法',
        result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    }
    return result.data;
  }
}

export const ZodBody = <T>(schema: ZodType<T>) => Body(new ZodValidationPipe(schema));
export const ZodQuery = <T>(schema: ZodType<T>) => Query(new ZodValidationPipe(schema));
