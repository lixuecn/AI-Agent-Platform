import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_INPUT_SCHEMA,
  DEFAULT_OUTPUT_SCHEMA,
  PROTOCOL_VERSION,
} from '@agent-studio/contracts';
import type { GatewayTarget } from '../src';

export const PROVIDER_TOKEN = 'gateway-test-token-0123456789';
const serviceEntry = path.resolve(
  import.meta.dirname,
  '../../../agent-provider-service/src/server.mjs',
);

/** 以子进程启动 05 独立示例服务（mock 模式），从日志读取实际端口。 */
export async function startProvider(): Promise<{ url: string; child: ChildProcess }> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serviceEntry], {
    env: {
      PATH: process.env.PATH,
      AGENT_SERVICE_TOKEN: PROVIDER_TOKEN,
      PORT: '0',
      HOST: '127.0.0.1',
      DATA_DIR: mkdtempSync(path.join(os.tmpdir(), 'gateway-provider-')),
      MOCK_IMAGE_DELAY_MS: '200',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const port = await new Promise<number>((resolve, reject) => {
    let buf = '';
    child.stdout!.on('data', (d: Buffer) => {
      buf += d.toString();
      const m = /"msg":"listening".*?"port":(\d+)/.exec(buf);
      if (m) resolve(Number(m[1]));
    });
    child.once('exit', (code) => reject(new Error(`provider exited ${code}`)));
  });
  return { url: `http://127.0.0.1:${port}`, child };
}

export function targetFor(base: string, over: Partial<GatewayTarget> = {}): GatewayTarget {
  return {
    agentId: 'agent-1',
    agentVersionId: 'version-1',
    version: 1,
    protocolVersion: PROTOCOL_VERSION,
    executionMode: 'sync',
    executeUrl: `${base}/agents/copywriter/tasks`,
    statusUrlTemplate: null,
    inputSchema: DEFAULT_INPUT_SCHEMA,
    outputSchema: DEFAULT_OUTPUT_SCHEMA,
    allowedArtifactTypes: ['text', 'image'],
    timeoutSeconds: 30,
    idempotencySupported: true,
    ...over,
  };
}

export const tokenResolver = (token = PROVIDER_TOKEN) => ({
  resolve: async () => ({ authType: 'bearer', secret: { reveal: () => token } }),
});

let seq = 0;
export function invokeParams(target: GatewayTarget, input: Record<string, unknown>) {
  seq += 1;
  const id = `inv_${Date.now()}_${seq}`;
  return {
    target,
    invocationId: id,
    idempotencyKey: id,
    requestId: `req_${seq}`,
    input,
    jobId: 'job_1',
    runId: 'run_1',
    nodeId: 'node_1',
    outboundConsent: true,
  };
}
