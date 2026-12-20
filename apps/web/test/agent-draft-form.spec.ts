import { describe, expect, it } from 'vitest';
import { AGENT_DRAFT_DEFAULTS, createAgentDraftSchemas } from '@agent-studio/contracts';
import { toDraft, toFormValues } from '../src/pages/developer/agents/AgentDraftForm';

describe('07 草稿表单 toDraft', () => {
  const values = {
    name: ' 名称 ',
    description: '',
    tags: [],
    allowedArtifactTypes: [],
    capabilityIds: [],
    inputSchema: '  ',
    outputSchema: '{"type":"object"}',
    executionMode: 'async',
    priceMode: 'fixed',
    priceCredits: 10,
  } as never;

  it('修改时被清空的字段（文本、能力、空 Schema）发送 null；标签等空数组原样保留', () => {
    expect(toDraft(values, true)).toEqual({
      name: '名称',
      description: null,
      tags: [],
      allowedArtifactTypes: [],
      capabilityIds: null,
      inputSchema: null,
      outputSchema: { type: 'object' },
      executionMode: 'async',
      priceMode: 'fixed',
      priceCredits: 10,
    });
  });

  it('创建时省略空字段；同步模式与免费服务清掉残留的隐藏字段', () => {
    const d = toDraft(
      {
        ...(values as object),
        executionMode: 'sync',
        statusUrlTemplate: 'https://a.example.com/t/{externalTaskId}',
        priceMode: 'free',
      } as never,
      true,
    );
    expect(d).toMatchObject({
      statusUrlTemplate: null,
      cancelUrlTemplate: null,
      priceCredits: null,
    });
    expect(toDraft(values, false)).not.toHaveProperty('description');
  });

  it('无标签的完整草稿经表单往返后仍通过完整校验', () => {
    const complete = createAgentDraftSchemas({ allowInsecureEndpoints: false }).complete;
    const draft = {
      ...AGENT_DRAFT_DEFAULTS,
      name: '无标签',
      description: '描述',
      category: 'writing',
      capabilityIds: ['text.copywrite'],
      executeUrl: 'https://agent.example.com/run',
      healthUrl: 'https://agent.example.com/health',
    };
    expect(draft.tags).toEqual([]);
    expect(complete.safeParse(draft).success).toBe(true);
    const sent = toDraft(toFormValues(draft as never), true);
    const merged = Object.fromEntries(
      Object.entries({ ...draft, ...sent }).filter(([, v]) => v !== null),
    );
    expect(complete.safeParse(merged).success).toBe(true);
  });
});
