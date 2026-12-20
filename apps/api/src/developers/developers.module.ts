import { Module } from '@nestjs/common';
import { DeveloperReviewController, DevelopersController } from './developers.controller.js';
import { DevelopersService } from './developers.service.js';

@Module({
  controllers: [DevelopersController, DeveloperReviewController],
  providers: [DevelopersService],
  exports: [DevelopersService],
})
export class DevelopersModule {}
