import { ConfigError, loadEnv } from './config/env.js';
import { createApp } from './bootstrap.js';

async function main(): Promise<void> {
  let env;
  try {
    env = loadEnv();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
  const app = await createApp(env);
  await app.listen(env.PORT);
}

void main();
