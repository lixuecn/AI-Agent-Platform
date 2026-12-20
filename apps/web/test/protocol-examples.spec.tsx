import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import {
  asyncAcceptedSchema,
  healthSchema,
  invocationRequestSchema,
  legacyMessagesRequestSchema,
  legacyMessagesResponseSchema,
  PROTOCOL_EXAMPLES,
  protocolFailureSchema,
  syncResultSchema,
  taskStatusSchema,
} from '@agent-studio/contracts';
import { AgentProtocolDocs, type ProtocolExampleName } from '../src/pages/docs/AgentProtocol';

/** 06 REQ-005：接入文档中展示的每段示例 JSON 都必须通过对应的协议 Schema（严格模式）。 */
const SCHEMAS: Record<ProtocolExampleName, ZodType> = {
  health: healthSchema,
  invocationRequest: invocationRequestSchema,
  syncResult: syncResultSchema,
  asyncAccepted: asyncAcceptedSchema,
  taskStatusRunning: taskStatusSchema,
  failure: protocolFailureSchema,
  legacyMessagesRequest: legacyMessagesRequestSchema,
  legacyMessagesResponse: legacyMessagesResponseSchema,
};

describe('接入文档示例 JSON', () => {
  it('页面展示全部协议示例，且每段都通过契约 Schema 校验', () => {
    const { container } = render(
      <MemoryRouter>
        <AgentProtocolDocs />
      </MemoryRouter>,
    );
    const blocks = [...container.querySelectorAll<HTMLElement>('pre[data-example]')];
    const shown = new Set(blocks.map((b) => b.dataset.example));
    expect([...shown].sort()).toEqual(Object.keys(PROTOCOL_EXAMPLES).sort());
    for (const block of blocks) {
      const name = block.dataset.example as ProtocolExampleName;
      const parsed = SCHEMAS[name].safeParse(JSON.parse(block.textContent ?? ''));
      expect(parsed.success, `${name}: ${JSON.stringify(parsed.error?.issues)}`).toBe(true);
    }
  });

  it('不篡改过的示例无法通过：Schema 会拒绝错误的协议版本', () => {
    const bad = { ...PROTOCOL_EXAMPLES.syncResult, protocolVersion: 'v0' };
    expect(syncResultSchema.safeParse(bad).success).toBe(false);
  });
});
