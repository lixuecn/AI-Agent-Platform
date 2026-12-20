import type { StorageDriver } from '@agent-studio/contracts';
import { createPrismaClient } from '@agent-studio/database';
import { createBuiltinRegistry } from './builtin';
import { unavailablePlatformQuery } from './builtin/platform-query';
import { MockImageProvider } from './providers/mock-image';
import type { ToolRegistry } from './registry';
import { syncToolsToDb } from './sync';

/** 同步只读取定义元数据，不会执行工具：依赖用不可用的占位实现，误用时立即报错。 */
const definitionOnlyStorage = new Proxy({} as StorageDriver, {
  get() {
    throw new Error('definition-only registry: storage is unavailable');
  },
});

/** 只用于读取内置工具定义的注册中心（种子同步与展示用）。 */
export function builtinDefinitions(): ToolRegistry {
  return createBuiltinRegistry({
    storage: definitionOnlyStorage,
    imageProvider: new MockImageProvider(),
    platformQuery: unavailablePlatformQuery,
  });
}

/**
 * 种子脚本侧的工具同步（04 DES-001，P2-05）：根目录 `pnpm db:seed` 在数据库种子之后调用。
 * tools 依赖 database，反向调用会形成循环依赖，因此由 tools 包提供入口、根脚本编排。
 */
export async function syncBuiltinTools(databaseUrl: string): Promise<number> {
  const prisma = createPrismaClient(databaseUrl);
  try {
    return await syncToolsToDb(prisma, builtinDefinitions());
  } finally {
    await prisma.$disconnect();
  }
}
