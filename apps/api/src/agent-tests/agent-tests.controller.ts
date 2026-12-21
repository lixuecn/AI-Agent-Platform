import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import {
  type AgentTestRecordView,
  type RunAgentTestInput,
  runAgentTestSchema,
} from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, Roles } from '../auth/decorators.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { AgentTestsService } from './agent-tests.service.js';

const uuid = new ParseUUIDPipe();

/** 开发者接口测试（09 REQ-004）。 */
@Controller('developer/agents')
@Roles('DEVELOPER')
export class AgentTestsController {
  constructor(private readonly tests: AgentTestsService) {}

  @Post(':id/test')
  @HttpCode(200)
  run(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(runAgentTestSchema) body: RunAgentTestInput,
  ): Promise<AgentTestRecordView> {
    return this.tests.run(user, id, body);
  }

  @Get(':id/tests')
  recent(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
  ): Promise<AgentTestRecordView[]> {
    return this.tests.recent(user, id);
  }
}
