import { Controller, Get } from '@nestjs/common';
import type { ToolSummary } from '@agent-studio/contracts';
import { ToolsService } from './tools.service.js';

/** 可选工具列表（04 REQ-001.03），需登录。 */
@Controller('tools')
export class ToolsController {
  constructor(private readonly tools: ToolsService) {}

  @Get()
  list(): Promise<ToolSummary[]> {
    return this.tools.list();
  }
}
