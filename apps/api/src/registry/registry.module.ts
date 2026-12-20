import { Module } from '@nestjs/common';
import { CredentialsModule } from '../credentials/credentials.module.js';
import { VerificationModule } from '../verification/verification.module.js';
import { PlatformPublishPrerequisites } from './platform-prerequisites.js';
import { PublishPrerequisites } from './publish.ports.js';
import {
  AgentReviewController,
  CapabilitiesController,
  DeveloperAgentsController,
} from './registry.controller.js';
import { RegistryService } from './registry.service.js';

@Module({
  imports: [VerificationModule, CredentialsModule],
  controllers: [CapabilitiesController, DeveloperAgentsController, AgentReviewController],
  providers: [
    RegistryService,
    { provide: PublishPrerequisites, useClass: PlatformPublishPrerequisites },
  ],
  exports: [RegistryService, PublishPrerequisites],
})
export class RegistryModule {}
