import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import {
  type AgentMonitorQuery,
  agentMonitorQuerySchema,
  type AgentMonitorView,
} from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, Roles } from '../auth/decorators.js';
import { ZodQuery } from '../common/zod-validation.pipe.js';
import { GovernanceService } from './governance.service.js';

/** 开发者服务监控（10 REQ-004）。 */
@Controller('developer/agents')
@Roles('DEVELOPER')
export class GovernanceController {
  constructor(private readonly governance: GovernanceService) {}

  @Get(':id/metrics')
  metrics(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @ZodQuery(agentMonitorQuerySchema) query: AgentMonitorQuery,
  ): Promise<AgentMonitorView> {
    return this.governance.monitor(user, id, query);
  }
}
