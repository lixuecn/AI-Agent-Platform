import { Module } from '@nestjs/common';
import { ArtifactsService } from './artifacts.service.js';
import { ArtifactsController, RunDeliveryController } from './delivery.controller.js';
import { RunEventsHub } from './run-events.hub.js';
import { RunStreamService } from './run-stream.service.js';

/** 14 实时事件与成果交付：SSE、产物列表与下载。 */
@Module({
  controllers: [RunDeliveryController, ArtifactsController],
  providers: [RunEventsHub, RunStreamService, ArtifactsService],
  exports: [ArtifactsService],
})
export class DeliveryModule {}
