import { Module } from '@nestjs/common';
import { PublishPrerequisites } from './publish.ports.js';
import {
  AgentReviewController,
  CapabilitiesController,
  DeveloperAgentsController,
} from './registry.controller.js';
import { RegistryService } from './registry.service.js';

@Module({
  controllers: [CapabilitiesController, DeveloperAgentsController, AgentReviewController],
  providers: [RegistryService, PublishPrerequisites],
  exports: [RegistryService, PublishPrerequisites],
})
export class RegistryModule {}
