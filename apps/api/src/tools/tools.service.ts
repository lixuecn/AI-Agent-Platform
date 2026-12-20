import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { calcCredits, type StorageDriver, type ToolSummary } from '@agent-studio/contracts';
import { usage } from '@agent-studio/database';
import {
  createBuiltinRegistry,
  createImageProvider,
  syncToolsToDb,
  type ToolRegistry,
  unavailablePlatformQuery,
} from '@agent-studio/tools';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { STORAGE } from '../storage/storage.module.js';

/** 工具注册中心（04 DES-004）：启动时把内置定义同步到 tools 表；列出可选工具。 */
@Injectable()
export class ToolsService implements OnModuleInit {
  private readonly logger = new Logger(ToolsService.name);
  readonly registry: ToolRegistry;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE) storage: StorageDriver,
    @Inject(ENV) env: Env,
  ) {
    // api 只用定义做同步与展示；工具由 worker 中的运行时经网关执行（05/07）
    this.registry = createBuiltinRegistry({
      storage,
      imageProvider: createImageProvider(env),
      platformQuery: unavailablePlatformQuery,
    });
  }

  async onModuleInit(): Promise<void> {
    const count = await syncToolsToDb(this.prisma.client, this.registry);
    this.logger.log(`synced ${count} tool definitions`);
  }

  /** 已启用工具（注册中心当前版本），附参考积分；未配置单价的工具 referenceCredits 为 null。 */
  async list(): Promise<ToolSummary[]> {
    // 只列出注册中心当前版本且已启用的工具：历史版本或已移除的工具不可执行，不能出现在列表中（CR）
    const current = this.registry.list().map((d) => ({ id: d.id, version: d.version }));
    const rows = await this.prisma.client.tool.findMany({
      where: { enabled: true, OR: current },
      orderBy: { id: 'asc' },
    });
    const price = await usage.getActivePriceVersion(this.prisma.client).catch(() => null);
    return rows.map((r) => {
      let referenceCredits: number | null = null;
      const def = this.registry.get(r.id);
      if (price && def) {
        try {
          referenceCredits = calcCredits(price.table, def.usage(undefined as never));
        } catch {
          referenceCredits = null;
        }
      }
      return {
        id: r.id,
        version: r.version,
        name: r.name,
        description: r.description,
        inputSchema: r.inputSchema as Record<string, unknown>,
        riskLevel: r.riskLevel,
        referenceCredits,
      };
    });
  }
}
