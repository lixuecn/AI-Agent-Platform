import { createPrismaClient, credits, rewards, acceptance } from '../dist/index.js';
const db = createPrismaClient(process.env.DATABASE_URL);
try {
  const accounts = await credits.reconcile(db);
  const grants = await rewards.reconcileRewards(db);
  const settlements = await acceptance.reconcileSettlements(db);
  console.log({
    accounts: accounts.length,
    grants: grants.length,
    settlements: settlements.length,
  });
  if (accounts.length + grants.length + settlements.length) process.exitCode = 1;
} finally {
  await db.$disconnect();
}
