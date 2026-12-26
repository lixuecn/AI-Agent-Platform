import { randomBytes, randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import { CSRF_HEADER, IDEMPOTENCY_HEADER } from '@agent-studio/contracts';
import { createTestApp, prismaOf } from './helpers.js';
import { setup, orderAgent, publish } from './acceptance-fixtures.js';
import { developer } from './registry-helpers.js';
import { openApi } from '../src/openapi.js';

it('AT-02 逐路由验证跨账号订单、运行、通知和开发者 Agent 的对象权限', async () => {
  const { app, env } = await createTestApp({
    CREDENTIALS_MASTER_KEY: randomBytes(32).toString('base64'),
  });
  try {
    const c = await setup(app, 'ownership');
    const agentId = await publish(c, 20);
    const { jobId, runId } = await orderAgent(c, agentId, 100);
    const note = await prismaOf(app).notification.create({
      data: {
        userId: c.user.userId,
        type: 'REVIEW_REMINDER',
        title: 'test',
        body: 'test',
        businessKey: randomUUID(),
      },
    });
    const other = await developer(app, 'other-matrix@example.com');
    const keys: Record<string, string> = {
      'developer/agents': agentId,
      jobs: jobId,
      runs: runId,
      notifications: note.id,
    };
    const bodies: Record<string, object> = {
      'patch /developer/agents/{id}': { draftRevision: 1, draft: { name: '别人的服务' } },
      'post /developer/agents/{id}/verify': { method: 'dns' },
      'post /developer/agents/{id}/credentials': {
        authType: 'bearer',
        secret: randomUUID(),
        expectedRevision: 0,
        expectedHost: 'example.com',
      },
      'post /developer/agents/{id}/publish': { draftRevision: 1 },
      'post /developer/agents/{id}/test': { mode: 'contract', input: { prompt: 'test' } },
      'post /developer/agents/{id}/webhook-secret': { expectedVersion: 0 },
      'post /jobs/{id}/review': { decision: 'accept', settleCredits: 22, runId },
      'post /jobs/{id}/redo': { heldCredits: 100, runId },
      'post /jobs/{id}/ratings': { agentId, rating: 5 },
      'post /jobs/{id}/retry': { budgetCredits: 100 },
    };
    let tested = 0;
    for (const [path, operations] of Object.entries(openApi(env).paths)) {
      const group = path.match(/^\/(.+?)\/\{id\}/)?.[1];
      if (!group || !keys[group]) continue;
      for (const method of Object.keys(operations)) {
        const label = method + ' ' + path;
        const url = '/api/v1' + path.replace('{id}', keys[group]!);
        const req =
          method === 'get'
            ? other.agent.get(url)
            : method === 'delete'
              ? other.agent.delete(url + '?expectedRevision=0').set(CSRF_HEADER, other.csrf)
              : method === 'patch'
                ? other.patch(url)
                : other.post(url);
        if (method !== 'get' && method !== 'delete')
          req.set(IDEMPOTENCY_HEADER, randomUUID()).send(bodies[label] ?? {});
        const result = await req.timeout(3000);
        expect
          .soft([403, 404], label + ' ' + result.status + ' ' + result.body.code)
          .toContain(result.status);
        tested++;
      }
    }
    expect(tested).toBeGreaterThanOrEqual(22);
    const url = '/api/v1/notifications/' + note.id + '/read';
    await c.user.post(url).expect(204);
    await c.user.post(url).expect(204);
  } finally {
    await app.close();
  }
});
