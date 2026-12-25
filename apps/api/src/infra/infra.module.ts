import { Metrics } from './metrics.js';
import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service.js';
import { RedisService } from './redis.service.js';

@Global()
@Module({
  providers: [Metrics, PrismaService, RedisService],
  exports: [Metrics, PrismaService, RedisService],
})
export class InfraModule {}
