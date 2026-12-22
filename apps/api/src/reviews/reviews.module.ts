import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { AcceptanceService } from './acceptance.service.js';
import { RatingsService } from './ratings.service.js';
import {
  JobReviewsController,
  NotificationsController,
  ReviewReportsController,
} from './reviews.controller.js';

/** 成果验收、重做、人工处理、评价与站内通知（16）。 */
@Module({
  imports: [AuditModule],
  controllers: [JobReviewsController, ReviewReportsController, NotificationsController],
  providers: [AcceptanceService, RatingsService],
  exports: [AcceptanceService, RatingsService],
})
export class ReviewsModule {}
