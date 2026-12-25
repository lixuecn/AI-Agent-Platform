import { writeFileSync } from 'node:fs';
import { z } from 'zod';
import { workflowDefinitionSchema, runStreamSchemas } from '@agent-studio/contracts';
import { openApi } from '../dist/openapi.js';
import { loadEnv } from '../dist/config/env.js';
const env = loadEnv({
  DATABASE_URL: 'postgresql://localhost/studio',
  REDIS_URL: 'redis://localhost',
});
const write = (file, data) =>
  writeFileSync(
    new URL('../../../infra/docs/' + file, import.meta.url),
    JSON.stringify(data, null, 2) + '\n',
  );
const doc = openApi(env);
if (!doc.paths['/health'] || !doc.paths['/jobs']?.post?.requestBody)
  throw Error('缺少核心路由或受理契约');
write('openapi.json', doc);
write('workflow.schema.json', z.toJSONSchema(workflowDefinitionSchema, { io: 'input' }));
// 运行事件与控制事件（snapshot.required）同一来源：contracts runStreamSchemas（19 CR B-I04）
write('events.schema.json', z.toJSONSchema(runStreamSchemas));
console.log(Object.keys(doc.paths).length + ' paths');
