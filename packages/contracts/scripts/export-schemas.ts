import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AGENT_PROTOCOL_JSON_SCHEMAS, toProtocolJsonSchema } from '../src/agent-protocol';

// 导出 Marketplace HTTP v1 协议的 JSON Schema（05 REQ-001.05）。结果提交到仓库，
// agent-protocol.spec 校验与源 Schema 一致；服务方（任意技术栈）可直接使用这些文件。
const outDir = path.resolve(import.meta.dirname, '../schemas/agent-protocol');
mkdirSync(outDir, { recursive: true });
for (const [file, schema] of Object.entries(AGENT_PROTOCOL_JSON_SCHEMAS)) {
  writeFileSync(
    path.join(outDir, file),
    `${JSON.stringify(toProtocolJsonSchema(schema), null, 2)}\n`,
  );
  console.log(`wrote schemas/agent-protocol/${file}`);
}
