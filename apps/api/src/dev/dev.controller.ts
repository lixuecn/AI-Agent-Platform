import {
  Controller,
  Get,
  HttpCode,
  Inject,
  Logger,
  Param,
  Post,
  type OnModuleDestroy,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import { z } from 'zod';
import { ErrorCode, QueueName, smokeResultKey, type SmokeJobData } from '@agent-studio/contracts';
import { Public, Roles } from '../auth/decorators.js';
import { AppException } from '../common/errors/app-exception.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { RedisService } from '../infra/redis.service.js';

const ENQUEUE_TIMEOUT_MS = 2000;
const smokeSchema = z.object({ echo: z.string().min(1).max(200) });

/** 仅非生产环境注册的冒烟接口（01 REQ-003.03）。 */
@Controller('dev')
@Public()
export class DevController implements OnModuleDestroy {
  private readonly queue: Queue<SmokeJobData>;
  private readonly logger = new Logger(DevController.name);

  constructor(@Inject(RedisService) private readonly redis: RedisService) {
    this.queue = new Queue<SmokeJobData>(QueueName.SYSTEM_SMOKE, {
      connection: redis.queueConnection,
    });
    this.queue.on('error', (err) => this.logger.warn(`smoke queue error: ${err.message}`));
  }

  @Post('smoke')
  @HttpCode(202)
  async enqueue(@ZodBody(smokeSchema) body: z.infer<typeof smokeSchema>) {
    const id = randomUUID();
    // BullMQ 的 add 会等待连接就绪，而 ioredis 会无限重连：未就绪直接 503，并给 add 加 2 秒上限
    if (this.redis.queueConnection.status !== 'ready') {
      throw new AppException(ErrorCode.SERVICE_UNAVAILABLE, '队列暂不可用，请稍后重试');
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.queue.add(
          'smoke',
          { id, echo: body.echo },
          { jobId: id, removeOnComplete: true, removeOnFail: 100 },
        ),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('enqueue timeout')), ENQUEUE_TIMEOUT_MS);
        }),
      ]);
    } catch (err) {
      this.logger.warn(`enqueue failed: ${(err as Error).message}`);
      throw new AppException(ErrorCode.SERVICE_UNAVAILABLE, '队列暂不可用，请稍后重试');
    } finally {
      clearTimeout(timer);
    }
    return { id };
  }

  @Get('smoke/:id')
  async result(@Param('id') id: string) {
    const value = await this.redis.client.get(smokeResultKey(id));
    if (value === null) throw new AppException(ErrorCode.NOT_FOUND, '结果尚未生成');
    return JSON.parse(value) as unknown;
  }

  /** 角色守卫验证用（02 REQ-005.01），仅非生产环境注册。 */
  @Get('admin-only')
  @Public()
  @Roles('ADMIN')
  adminOnly() {
    return { ok: true };
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
