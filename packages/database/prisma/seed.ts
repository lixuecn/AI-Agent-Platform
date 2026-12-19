import path from 'node:path';
import { config } from 'dotenv';
import { createPrismaClient } from '../src/client';
import { createPriceVersion } from '../src/repositories/usage';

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
  images: { 'openai/gpt-image-1': 40 },
  tools: { web_search: 2, http_request: 1 },
};

/** 幂等种子：重复执行不产生重复数据（01 REQ-005.03）。后续目录在此追加。 */
export async function seed(databaseUrl = process.env.DATABASE_URL ?? ''): Promise<void> {
  const prisma = createPrismaClient(databaseUrl);
  try {
    await prisma.meta.upsert({
      where: { key: 'seed_version' },
      create: { key: 'seed_version', value: '1' },
      update: { value: '1' },
    });
    // 03 DES-003：示例价格版本 v1（数值为示例，待确认项 4）；已有任意版本则不再写入
    if ((await prisma.priceVersion.count()) === 0) await createPriceVersion(prisma, EXAMPLE_PRICES);
  } finally {
    await prisma.$disconnect();
  }
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  seed().then(
    () => console.log('seed done'),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
