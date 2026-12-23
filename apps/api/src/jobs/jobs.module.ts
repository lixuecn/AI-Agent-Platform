import { Module } from '@nestjs/common';
import { MatchingModule } from '../scheduler/matching/matching.module.js';
import { AttachmentsService } from './attachments.service.js';
import { AttachmentsController, JobsController, RunsController } from './jobs.controller.js';
import { JobsQueryService } from './jobs-query.service.js';
import { JobsService } from './jobs.service.js';

/** 任务、报价、受理、取消与查询（13）。 */
@Module({
  imports: [MatchingModule],
  controllers: [JobsController, RunsController, AttachmentsController],
  providers: [JobsService, JobsQueryService, AttachmentsService],
  // 18：管理员受控取消
  exports: [JobsService],
})
export class JobsModule {}
