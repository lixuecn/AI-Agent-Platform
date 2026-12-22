import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import {
  ErrorCode,
  type WorkflowDetailView,
  type WorkflowSummaryView,
} from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, Public } from '../auth/decorators.js';
import { AppException } from '../common/errors/app-exception.js';
import { WorkflowsService } from './workflows.service.js';

/** 工作流中心（15 REQ-002.03）：模板列表与详情对游客公开（与服务市场一致）。 */
@Controller('workflows')
@Public()
export class WorkflowsController {
  constructor(private readonly workflows: WorkflowsService) {}

  @Get()
  list(): Promise<{ items: WorkflowSummaryView[] }> {
    return this.workflows.list();
  }

  @Get(':id')
  detail(
    @Param(
      'id',
      new ParseUUIDPipe({
        exceptionFactory: () => new AppException(ErrorCode.NOT_FOUND, '工作流不存在'),
      }),
    )
    id: string,
    @CurrentUser() user: AuthUser | undefined,
  ): Promise<WorkflowDetailView> {
    return this.workflows.detail(id, user?.id ?? null);
  }
}
