import { Module } from '@nestjs/common';
import { MatchingModule } from '../scheduler/matching/matching.module.js';
import { WorkflowsController } from './workflows.controller.js';
import { WorkflowsService } from './workflows.service.js';

/** 工作流中心（15）。 */
@Module({
  imports: [MatchingModule],
  controllers: [WorkflowsController],
  providers: [WorkflowsService],
  exports: [WorkflowsService],
})
export class WorkflowsModule {}
