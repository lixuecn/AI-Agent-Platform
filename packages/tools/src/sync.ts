import type { Db } from '@agent-studio/database';
import type { ToolRegistry } from './registry';
import { toJsonSchema } from './registry';

/**
 * 把代码内置定义同步到 tools 表（REQ-001.02）：(id, version) upsert；
 * enabled 由管理员控制，更新时不覆盖；HIGH 风险工具首次同步默认禁用。
 */
export async function syncToolsToDb(db: Db, registry: ToolRegistry): Promise<number> {
  for (const def of registry.list()) {
    const meta = {
      name: def.name,
      description: def.description,
      inputSchema: toJsonSchema(def.input) as object,
      outputSchema: toJsonSchema(def.output) as object,
      riskLevel: def.riskLevel,
      timeoutMs: def.timeoutMs,
      hasSideEffects: def.hasSideEffects,
    };
    await db.tool.upsert({
      where: { id_version: { id: def.id, version: def.version } },
      create: { id: def.id, version: def.version, ...meta, enabled: def.riskLevel !== 'HIGH' },
      update: meta,
    });
  }
  return registry.list().length;
}
