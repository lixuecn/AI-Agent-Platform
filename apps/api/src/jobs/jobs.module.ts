import { Module } from '@nestjs/common';
import { MatchingModule } from '../scheduler/matching/matching.module.js';
import { AttachmentsService } from './attachments.service.js';
import {
  AttachmentsController,
  JobsController,
  RunsController,
  SwitchRequestsController,
} from './jobs.controller.js';
import { SwitchRequestsService } from './switch-requests.service.js';
import { JobsQueryService } from './jobs-query.service.js';
import { JobsService } from './jobs.service.js';

/** 任务、报价、受理、取消与查询（13）。 */
@Module({
  imports: [MatchingModule],
  controllers: [JobsController, RunsController, SwitchRequestsController, AttachmentsController],
  providers: [JobsService, JobsQueryService, AttachmentsService, SwitchRequestsService],
  // 18：管理员受控取消
  exports: [JobsService],
})
export class JobsModule {}
