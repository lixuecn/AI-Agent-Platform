import { describe, expect, it } from 'vitest';
import {
  COPY_IMAGE_TEMPLATE,
  MARKETING_TEMPLATE,
  type WorkflowDefinition,
  type WorkflowErrorCode,
} from '@agent-studio/contracts';
import { validateWorkflow } from '../src';

interface LooseDef {
  schemaVersion: number;
  name: string;
  nodes: { id: string; type: string; position: { x: number; y: number }; data: object }[];
  edges: { id: string; source: string; target: string }[];
}
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** PRD §11.4 示例（按本平台的节点数据补上能力 ID，服务 ID 用 UUID） */
const PRD_EXAMPLE: LooseDef = {
  schemaVersion: 1,
  name: '文案及图片生成',
  nodes: [
    { id: 'start', type: 'start', position: { x: 100, y: 0 }, data: {} },
    {
      id: 'copy',
      type: 'agent',
      position: { x: 100, y: 120 },
      data: {
        capabilityId: 'text.copywrite',
        agentId: '00000000-0000-4000-8000-000000000001',
        agentVersion: 1,
        inputMapping: { prompt: 'job.input.prompt' },
      },
    },
    {
      id: 'image',
      type: 'agent',
      position: { x: 100, y: 240 },
      data: {
        capabilityId: 'image.generate',
        agentId: '00000000-0000-4000-8000-000000000002',
        agentVersion: 1,
        inputMapping: { prompt: 'nodes.copy.output.text' },
      },
    },
    { id: 'end', type: 'end', position: { x: 100, y: 360 }, data: {} },
  ],
  edges: [
    { id: 'e1', source: 'start', target: 'copy' },
    { id: 'e2', source: 'copy', target: 'image' },
    { id: 'e3', source: 'image', target: 'end' },
  ],
};

const codes = (input: unknown) => validateWorkflow(input).errors.map((e) => e.code);
const expectOnly = (input: unknown, code: WorkflowErrorCode) => {
  const r = validateWorkflow(input);
  expect(r.ok).toBe(false);
  expect(r.errors.map((e) => e.code)).toContain(code);
  return r.errors;
};
const agent = (id: string, mapping: Record<string, unknown> = {}) => ({
  id,
  type: 'agent',
  position: { x: 0, y: 0 },
  data: { capabilityId: 'text.copywrite', inputMapping: mapping },
});
const node = (id: string, type: string) => ({ id, type, position: { x: 0, y: 0 }, data: {} });
const edge = (id: string, source: string, target: string) => ({ id, source, target });

describe('15 REQ-001 工作流定义与结构校验', () => {
  it('PRD §11.4 示例与两个内置模板通过校验；默认值补齐（required、attachments）', () => {
    const r = validateWorkflow(PRD_EXAMPLE);
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    const copy = r.definition!.nodes[1]!.data as { required: boolean; attachments: boolean };
    expect(copy).toMatchObject({ required: true, attachments: false });
    for (const t of [COPY_IMAGE_TEMPLATE, MARKETING_TEMPLATE])
      expect(validateWorkflow(t.definition).errors).toEqual([]);
  });

  it('映射：${} 模板、函数调用、未知前缀、引用下游或非服务节点、非法键名被拒绝', () => {
    const bad = clone(PRD_EXAMPLE);
    (bad.nodes[1]!.data as { inputMapping: Record<string, unknown> }).inputMapping = {
      a: '${job.input.prompt}',
      b: 'eval("1")',
      c: 'process.env.SECRET',
      d: 'nodes.image.output.text',
      e: 'nodes.start.output.text',
      f: 'nodes.copy.output.text',
      g: 'job.input',
      h: 'nodes.copy.output.json',
      i: 'job.input.__proto__.x',
    };
    const errs = validateWorkflow(bad).errors;
    const byKey = Object.fromEntries(errs.map((e) => [e.key, e.code]));
    expect(byKey).toMatchObject({
      a: 'MAPPING_INVALID',
      b: 'MAPPING_INVALID',
      c: 'MAPPING_INVALID',
      d: 'MAPPING_NOT_UPSTREAM',
      e: 'MAPPING_NOT_UPSTREAM',
      // 引用自身也不是上游
      f: 'MAPPING_NOT_UPSTREAM',
      g: 'MAPPING_INVALID',
      h: 'MAPPING_INVALID',
    });
    // 字段名是普通标识符：__proto__ 语法上允许，但取值时只读自有属性（见 dag-engine.spec）
    expect(byKey.i).toBeUndefined();
    expect(errs.every((e) => e.nodeId === 'copy')).toBe(true);

    const badKey = clone(PRD_EXAMPLE);
    (badKey.nodes[1]!.data as { inputMapping: Record<string, unknown> }).inputMapping = {
      'a-b': 'job.input.prompt',
    };
    expect(codes(badKey)).toEqual(['SCHEMA_INVALID']);
    // 常量：只接受 {literal}，其他对象形状属于格式错误
    const lit = clone(PRD_EXAMPLE);
    (lit.nodes[1]!.data as { inputMapping: Record<string, unknown> }).inputMapping = {
      a: { literal: 'x'.repeat(5000) },
      b: { literal: { ok: true } },
    };
    expect(validateWorkflow(lit).errors.map((e) => [e.key, e.code])).toEqual([
      ['a', 'LITERAL_TOO_LARGE'],
    ]);
    const shape = clone(PRD_EXAMPLE);
    (shape.nodes[1]!.data as { inputMapping: Record<string, unknown> }).inputMapping = {
      a: { fn: 'x' },
    };
    expect(codes(shape)).toEqual(['SCHEMA_INVALID']);
  });

  it('唯一开始：没有或多个开始节点、开始节点有入边', () => {
    const none = {
      ...PRD_EXAMPLE,
      nodes: PRD_EXAMPLE.nodes.filter((n) => n.type !== 'start'),
      edges: PRD_EXAMPLE.edges.slice(1),
    };
    expectOnly(none, 'START_COUNT');
    const two = clone(PRD_EXAMPLE);
    two.nodes.push(node('start2', 'start'));
    two.edges.push(edge('e9', 'start2', 'copy'));
    expectOnly(two, 'START_COUNT');
    const incoming = clone(PRD_EXAMPLE);
    incoming.edges.push(edge('e9', 'copy', 'start'));
    expectOnly(incoming, 'START_HAS_INCOMING');
  });

  it('可达结束：没有结束节点、多个结束节点、结束节点有出边、节点到不了结束、节点从开始不可达', () => {
    const noEnd = {
      ...PRD_EXAMPLE,
      nodes: PRD_EXAMPLE.nodes.filter((n) => n.type !== 'end'),
      edges: PRD_EXAMPLE.edges.slice(0, 2),
    };
    expectOnly(noEnd, 'END_COUNT');
    const twoEnds = clone(PRD_EXAMPLE);
    twoEnds.nodes.push(node('end2', 'end'));
    twoEnds.edges.push(edge('e9', 'copy', 'end2'));
    expectOnly(twoEnds, 'END_COUNT');
    const endOut = clone(PRD_EXAMPLE);
    endOut.nodes.push(agent('after'));
    endOut.edges.push(edge('e9', 'end', 'after'));
    expect(codes(endOut)).toContain('END_HAS_OUTGOING');
    const deadEnd = clone(PRD_EXAMPLE);
    deadEnd.nodes.push(agent('side'));
    deadEnd.edges.push(edge('e9', 'copy', 'side'));
    expect(validateWorkflow(deadEnd).errors).toContainEqual(
      expect.objectContaining({ code: 'DEAD_END', nodeId: 'side' }),
    );
    const island = clone(PRD_EXAMPLE);
    island.nodes.push(agent('island'));
    island.edges.push(edge('e9', 'island', 'end'));
    expect(validateWorkflow(island).errors).toContainEqual(
      expect.objectContaining({ code: 'UNREACHABLE', nodeId: 'island' }),
    );
  });

  it('悬空边、重复边、节点与连线 ID 重复或格式不正确', () => {
    const dangling = clone(PRD_EXAMPLE);
    dangling.edges.push(edge('e9', 'copy', 'ghost'));
    expect(validateWorkflow(dangling).errors).toContainEqual(
      expect.objectContaining({ code: 'DANGLING_EDGE', edgeId: 'e9' }),
    );
    const dupEdge = clone(PRD_EXAMPLE);
    dupEdge.edges.push(edge('e9', 'copy', 'image'));
    expectOnly(dupEdge, 'DUPLICATE_EDGE');
    const dupNode = clone(PRD_EXAMPLE);
    dupNode.nodes.push(agent('copy'));
    expect(validateWorkflow(dupNode).errors).toContainEqual(
      expect.objectContaining({ code: 'DUPLICATE_ID', nodeId: 'copy' }),
    );
    const dupEdgeId = clone(PRD_EXAMPLE);
    dupEdgeId.edges[1]!.id = 'e1';
    expect(validateWorkflow(dupEdgeId).errors).toContainEqual(
      expect.objectContaining({ code: 'DUPLICATE_ID', edgeId: 'e1' }),
    );
    const badId = clone(PRD_EXAMPLE);
    badId.nodes[1]!.id = '1copy';
    badId.edges[0]!.target = '1copy';
    badId.edges[1]!.source = '1copy';
    expect(validateWorkflow(badId).errors).toContainEqual(
      expect.objectContaining({ code: 'INVALID_ID', nodeId: '1copy' }),
    );
  });

  it('无环：自环与多节点环', () => {
    const self = clone(PRD_EXAMPLE);
    self.edges.push(edge('e9', 'copy', 'copy'));
    expect(validateWorkflow(self).errors).toContainEqual(
      expect.objectContaining({ code: 'CYCLE', nodeId: 'copy' }),
    );
    const loop = clone(PRD_EXAMPLE);
    loop.edges.push(edge('e9', 'image', 'copy'));
    const errs = validateWorkflow(loop).errors.filter((e) => e.code === 'CYCLE');
    expect(errs.map((e) => e.nodeId).sort()).toEqual(['copy', 'end', 'image']);
  });

  it('并行出边 ≥ 2、汇聚入边 ≥ 2', () => {
    const def: WorkflowDefinition = clone(MARKETING_TEMPLATE.definition);
    def.edges = def.edges.filter((e) => e.id !== 'e3' && e.id !== 'e5');
    def.edges.push(edge('e11', 'start', 'analysis'), edge('e12', 'analysis', 'copy'));
    const errs = validateWorkflow(def).errors;
    expect(errs).toContainEqual(
      expect.objectContaining({ code: 'PARALLEL_FANOUT', nodeId: 'fork' }),
    );
    expect(errs).toContainEqual(expect.objectContaining({ code: 'MERGE_FANIN', nodeId: 'join' }));
  });

  it('节点数 ≤ 20、至少一个服务节点', () => {
    const many = clone(PRD_EXAMPLE);
    let prev = 'image';
    many.edges = many.edges.filter((e) => e.id !== 'e3');
    for (let i = 0; i < 17; i++) {
      many.nodes.push(agent(`n${i}`));
      many.edges.push(edge(`x${i}`, prev, `n${i}`));
      prev = `n${i}`;
    }
    many.edges.push(edge('xe', prev, 'end'));
    expect(many.nodes).toHaveLength(21);
    expect(codes(many)).toEqual(['TOO_MANY_NODES']);
    const noAgent = {
      ...PRD_EXAMPLE,
      nodes: [node('start', 'start'), node('end', 'end')],
      edges: [edge('e1', 'start', 'end')],
    };
    expect(codes(noAgent)).toEqual(['NO_AGENT']);
    // 全部服务节点都可选：没有明确的成功条件（R2-I03）
    const allOptional = clone(PRD_EXAMPLE);
    for (const n of allOptional.nodes)
      if (n.type === 'agent') (n.data as { required?: boolean }).required = false;
    expect(codes(allOptional)).toEqual(['NO_REQUIRED_AGENT']);
  });

  it('格式错误（未知节点类型、缺少能力、schemaVersion 不对）返回 SCHEMA_INVALID；一次返回全部错误', () => {
    expect(codes({ ...PRD_EXAMPLE, schemaVersion: 2 })).toEqual(['SCHEMA_INVALID']);
    const unknown = clone(PRD_EXAMPLE) as { nodes: { type: string }[] };
    unknown.nodes[1]!.type = 'condition';
    expect(codes(unknown)).toContain('SCHEMA_INVALID');
    const multi = clone(PRD_EXAMPLE);
    multi.edges.push(edge('e9', 'copy', 'ghost'), edge('e10', 'image', 'copy'));
    (multi.nodes[2]!.data as { inputMapping: Record<string, unknown> }).inputMapping = {
      p: 'x.y',
    };
    expect(new Set(codes(multi))).toEqual(new Set(['DANGLING_EDGE', 'CYCLE', 'MAPPING_INVALID']));
  });
});
