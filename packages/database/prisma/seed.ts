import path from 'node:path';
import { config } from 'dotenv';
import { createPrismaClient } from '../src/client';
import { type PriceTable, priceTableSchema } from '@agent-studio/contracts';
import { createPriceVersion, withPriceVersionLock } from '../src/repositories/usage';
import { seedCapabilities } from '../src/repositories/registry';
import { seedWorkflowTemplates } from '../src/repositories/workflows';

config({ path: path.resolve(import.meta.dirname, '../../../.env'), quiet: true });

/** 示例价格表：每 1000 Token / 每次调用的积分。mock/mock-model 供本地与测试使用。 */
export const EXAMPLE_PRICES = {
  models: {
    'mock/mock-model': { inputPer1k: 1, outputPer1k: 2 },
    'openai/gpt-4o-mini': { inputPer1k: 1, outputPer1k: 4 },
    'openai/gpt-4o': { inputPer1k: 5, outputPer1k: 15 },
    'anthropic/claude-haiku-5-5': { inputPer1k: 2, outputPer1k: 10 },
    'anthropic/claude-sonnet-5-5': { inputPer1k: 6, outputPer1k: 30 },
  },
  images: { 'mock/mock-image': 10, 'openai/gpt-image-1': 40 },
  // 04 预置工具：未配置单价的工具不可用
  tools: { 'file.generate': 1, 'platform.query': 0, web_search: 2, http_request: 1 },
};

/** 把示例中缺失的条目补进当前价格表；没有缺失时返回 null。 */
export function mergeMissingPrices(current: PriceTable, example: PriceTable): PriceTable | null {
  let changed = false;
  const merge = <T>(cur: Record<string, T>, ex: Record<string, T>) => {
    const out = { ...cur };
    for (const [k, v] of Object.entries(ex))
      if (!(k in out)) {
        out[k] = v;
        changed = true;
      }
    return out;
  };
  const merged = {
    models: merge(current.models, example.models),
    images: merge(current.images, example.images),
    tools: merge(current.tools, example.tools),
  };
  return changed ? merged : null;
}

/** 幂等种子：重复执行不产生重复数据（01 REQ-005.03）。后续目录在此追加。 */
export async function seed(databaseUrl = process.env.DATABASE_URL ?? ''): Promise<void> {
  const prisma = createPrismaClient(databaseUrl);
  try {
    await prisma.meta.upsert({
      where: { key: 'seed_version' },
      create: { key: 'seed_version', value: '1' },
      update: { value: '1' },
    });
    // 03 DES-003 / 04：示例价格（数值为示例）。空库写入完整示例；已有价格时只补缺失的内置条目，
    // 绝不覆盖已有单价（管理员可能已调整）。比较按键进行，与 JSONB 键序无关
    // 存在未来生效的计划版本时不自动补齐：新建的立即生效版本会让计划价格提前生效或永久失效（CR）
    // 读取、判断与新建在同一把价格版本锁内完成，不能与并发的价格发布交错（04 CR）
    const skipped = await withPriceVersionLock(prisma, async (tx) => {
      const now = new Date();
      const active = await tx.priceVersion.findFirst({
        where: { effectiveFrom: { lte: now } },
        orderBy: { version: 'desc' },
      });
      const scheduled = await tx.priceVersion.count({ where: { effectiveFrom: { gt: now } } });
      if (scheduled > 0) return true;
      if (!active) await createPriceVersion(tx, EXAMPLE_PRICES);
      else {
        const merged = mergeMissingPrices(priceTableSchema.parse(active.items), EXAMPLE_PRICES);
        if (merged) await createPriceVersion(tx, merged);
      }
      return false;
    });
    // 07 REQ-001：能力字典（只补缺失条目）
    await seedCapabilities(prisma);
    // 15 REQ-002.02：内置工作流模板（按 key 幂等，定义变化时新增版本）
    await seedWorkflowTemplates(prisma);
    if (skipped) console.warn('存在未来生效的价格版本，跳过内置价格补齐，请在价格管理中手动补充');
  } finally {
    await prisma.$disconnect();
  }
}

const USAGE = `用法：pnpm --filter @agent-studio/database db:seed [--help]

写入幂等种子数据（元数据、能力字典、示例价格版本；已有价格时只补缺失条目，存在计划版本时跳过）。
读取环境变量 DATABASE_URL（未设置时读取仓库根目录 .env）。

选项：
  -h, --help  显示本帮助，不连接数据库`;

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  // 先解析参数：帮助请求与未知参数都不连接数据库（CR）
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    process.exit(0);
  }
  if (args.length > 0) {
    console.error(`未知参数：${args.join(' ')}\n\n${USAGE}`);
    process.exit(2);
  }
  seed().then(
    () => console.log('seed done'),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
