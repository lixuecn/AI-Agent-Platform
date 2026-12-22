import { describe, expect, it } from 'vitest';
import {
  COPY_IMAGE_TEMPLATE,
  MARKETING_TEMPLATE,
  type WorkflowDefinition,
} from '@agent-studio/contracts';
import {
  compileWorkflow,
  type NodeState,
  nextStep,
  resolveInput,
  workflowDeadlineMs,
} from '../src';

const marketing = compileWorkflow(MARKETING_TEMPLATE.definition);
const serial = compileWorkflow(COPY_IMAGE_TEMPLATE.definition);

describe('15 REQ-004 DAG 编排（纯函数）', () => {
  it('编译：结构节点折叠为依赖；拓扑顺序；End 的上游是最终输出', () => {
    expect(marketing.agents.map((a) => [a.id, a.deps])).toEqual([
      ['research', []],
      ['analysis', []],
      ['copy', ['analysis', 'research']],
      ['image', ['copy']],
      ['review', ['copy', 'image']],
    ]);
    expect(marketing.outputs).toEqual(['review']);
    expect(serial.outputs).toEqual(['image']);
  });

  it('串行：上游成功后下游才 READY；并行两分支同时 READY；汇聚等待全部必需输入', () => {
    expect(nextStep(serial, {}).ready).toEqual(['copy']);
    expect(nextStep(serial, { copy: 'RUNNING' }).ready).toEqual([]);
    expect(nextStep(serial, { copy: 'SUCCEEDED' }).ready).toEqual(['image']);
    expect(nextStep(serial, { copy: 'SUCCEEDED', image: 'SUCCEEDED' }).done).toBe('succeeded');

    expect(nextStep(marketing, {}).ready).toEqual(['research', 'analysis']);
    expect(nextStep(marketing, { research: 'SUCCEEDED', analysis: 'RUNNING' }).ready).toEqual([]);
    expect(
      nextStep(marketing, { research: 'SUCCEEDED', analysis: 'WAITING_EXTERNAL' }).ready,
    ).toEqual([]);
    expect(nextStep(marketing, { research: 'SUCCEEDED', analysis: 'SUCCEEDED' }).ready).toEqual([
      'copy',
    ]);
    // 已 READY / 运行中的节点不会再次 READY（幂等推进）
    expect(
      nextStep(marketing, { research: 'SUCCEEDED', analysis: 'SUCCEEDED', copy: 'READY' }).ready,
    ).toEqual([]);
  });

  it('必需节点失败：下游 SKIPPED（级联）、无关的待执行节点停止派发（CANCELLED）、进行中的等待终态后 failed', () => {
    const r = nextStep(marketing, { research: 'FAILED', analysis: 'RUNNING' });
    expect(r).toMatchObject({
      ready: [],
      skip: ['copy', 'image', 'review'],
      cancel: [],
      failedNode: 'research',
      failing: true,
      done: null,
    });
    const after = nextStep(marketing, {
      research: 'FAILED',
      analysis: 'SUCCEEDED',
      copy: 'SKIPPED',
      image: 'SKIPPED',
      review: 'SKIPPED',
    });
    expect(after.done).toBe('failed');
    // 分支：image 失败时，与之无依赖关系的 review 之外没有待执行节点；review 依赖 image → SKIPPED
    const img = nextStep(marketing, {
      research: 'SUCCEEDED',
      analysis: 'SUCCEEDED',
      copy: 'SUCCEEDED',
      image: 'FAILED',
    });
    expect(img).toMatchObject({ skip: ['review'], done: 'failed', failedNode: 'image' });
  });

  it('失败中不产生新的 READY：无依赖关系的待执行节点取消；中止（总期限到）同样处理', () => {
    const def: WorkflowDefinition = JSON.parse(JSON.stringify(MARKETING_TEMPLATE.definition));
    // 让 analysis 后面多一个只依赖它的节点
    def.nodes.push({
      id: 'extra',
      type: 'agent',
      position: { x: 0, y: 0 },
      data: {
        capabilityId: 'text.review',
        required: true,
        attachments: false,
        inputMapping: {},
      },
    });
    def.edges.push(
      { id: 'x1', source: 'analysis', target: 'extra' },
      { id: 'x2', source: 'extra', target: 'join' },
    );
    def.edges = def.edges.filter((e) => e.id !== 'e5');
    const wf = compileWorkflow(def);
    const r = nextStep(wf, { research: 'FAILED', analysis: 'SUCCEEDED' });
    expect(r.ready).toEqual([]);
    expect(r.cancel).toEqual(['extra']);
    expect(r.skip).toEqual(['copy', 'image', 'review']);
    // 中止时停止派发的节点取消，其下游同样取消（被取消不是失败，不按阻断标 SKIPPED，R5-I04）
    const abort = nextStep(serial, {}, { abort: true });
    expect(abort).toMatchObject({ ready: [], cancel: ['copy', 'image'], skip: [], done: 'failed' });
    expect(abort.failedNode).toBe('copy');
  });

  it('可选节点失败不阻断：下游照常 READY，Run 可成功', () => {
    const def: WorkflowDefinition = JSON.parse(JSON.stringify(MARKETING_TEMPLATE.definition));
    const analysis = def.nodes.find((n) => n.id === 'analysis')!;
    (analysis.data as { required: boolean }).required = false;
    const wf = compileWorkflow(def);
    expect(nextStep(wf, { research: 'SUCCEEDED', analysis: 'FAILED' })).toMatchObject({
      ready: ['copy'],
      failing: false,
    });
    expect(
      nextStep(wf, {
        research: 'SUCCEEDED',
        analysis: 'FAILED',
        copy: 'SUCCEEDED',
        image: 'SUCCEEDED',
        review: 'SUCCEEDED',
      }).done,
    ).toBe('succeeded');
  });

  /** start → 节点按顺序 → end 的自定义 DAG：spec = [id, deps, required] */
  const custom = (spec: [string, string[], boolean][]) => {
    const nodes: WorkflowDefinition['nodes'] = [
      { id: 'start', type: 'start', position: { x: 0, y: 0 }, data: {} },
      { id: 'end', type: 'end', position: { x: 0, y: 0 }, data: {} },
    ];
    const edges: WorkflowDefinition['edges'] = [];
    const hasChild = new Set(spec.flatMap(([, deps]) => deps));
    for (const [id, deps, required] of spec) {
      nodes.push({
        id,
        type: 'agent',
        position: { x: 0, y: 0 },
        data: { capabilityId: 'text.review', required, attachments: false, inputMapping: {} },
      });
      if (deps.length === 0) edges.push({ id: `s-${id}`, source: 'start', target: id });
      for (const d of deps) edges.push({ id: `${d}-${id}`, source: d, target: id });
      if (!hasChild.has(id)) edges.push({ id: `${id}-e`, source: id, target: 'end' });
    }
    return compileWorkflow({ schemaVersion: 1, name: 't', nodes, edges } as WorkflowDefinition);
  };

  it('R5-I04：必需节点失败经过可选中间节点：后续节点仍是 SKIPPED；无关分支被取消的必需节点不让其下游变 SKIPPED', () => {
    const wf = custom([
      ['a', [], true],
      ['b', ['a'], false],
      ['c', ['b'], true],
      ['x', [], true],
      ['y', ['x'], true],
    ]);
    const r = nextStep(wf, { a: 'FAILED' });
    expect(r.skip).toEqual(['b', 'c']);
    expect(r.cancel).toEqual(['x', 'y']);
    expect(r.failedNode).toBe('a');
    expect(r.done).toBe('failed');
  });

  it('R5-I02：失败根因取真正 FAILED 的必需节点，不被排在前面的取消节点覆盖', () => {
    // b 排在 x 前面：b 因等待重读仍是 PENDING，x 映射失败
    const wf = custom([
      ['u', [], true],
      ['b', ['u'], true],
      ['x', ['u'], true],
      ['j', ['b', 'x'], true],
    ]);
    const r = nextStep(wf, { u: 'SUCCEEDED', x: 'FAILED' });
    expect(r.skip).toEqual(['j']);
    expect(r.cancel).toEqual(['b']);
    expect(r.failedNode).toBe('x');
    expect(r.done).toBe('failed');
  });

  it('总期限 = min(关键路径超时之和, 上限)', () => {
    const t: Record<string, number> = {
      research: 100,
      analysis: 300,
      copy: 50,
      image: 200,
      review: 10,
    };
    // 关键路径：analysis(300) → copy(50) → image(200) → review(10)
    expect(workflowDeadlineMs(marketing, (id) => t[id]!, 10_000)).toBe(560);
    expect(workflowDeadlineMs(marketing, (id) => t[id]!, 500)).toBe(500);
  });
});

describe('15 REQ-004.02 输入映射', () => {
  const ok = (status: NodeState, text: string | null, artifactIds: string[] = []) => ({
    status,
    text,
    artifactIds,
  });

  it('只取映射声明的字段：任务输入、上游文本、JSON 字段、产物引用（单独返回）、常量', () => {
    const r = resolveInput(
      {
        prompt: 'job.input.prompt',
        brand: 'job.input.meta.brand',
        copy: 'nodes.copy.output.text',
        tone: 'nodes.copy.output.json.style.tone',
        images: 'nodes.image.artifacts',
        lang: { literal: 'zh' },
      },
      {
        jobInput: { prompt: '春季新品', meta: { brand: 'ACME' }, secret: 'x' },
        nodes: {
          copy: ok('SUCCEEDED', JSON.stringify({ style: { tone: '活泼' } })),
          image: ok('SUCCEEDED', '', ['a1', 'a2']),
        },
      },
    );
    expect(r).toEqual({
      ok: true,
      input: {
        prompt: '春季新品',
        brand: 'ACME',
        copy: JSON.stringify({ style: { tone: '活泼' } }),
        tone: '活泼',
        lang: 'zh',
      },
      artifacts: [{ key: 'images', artifactIds: ['a1', 'a2'] }],
    });
  });

  it('来源缺失 → MAPPING_UNRESOLVED；有默认值时取默认值；只读自有属性（原型链字段视为缺失）', () => {
    expect(resolveInput({ p: 'job.input.missing' }, { jobInput: {}, nodes: {} })).toMatchObject({
      ok: false,
      key: 'p',
    });
    expect(
      resolveInput(
        { p: 'nodes.copy.output.json.a' },
        { jobInput: {}, nodes: { copy: ok('SUCCEEDED', '不是 JSON') } },
      ),
    ).toMatchObject({ ok: false, key: 'p' });
    expect(
      resolveInput({ p: { path: 'job.input.missing', default: 'd' } }, { jobInput: {}, nodes: {} }),
    ).toEqual({ ok: true, input: { p: 'd' }, artifacts: [] });
    expect(resolveInput({ p: 'job.input.__proto__' }, { jobInput: {}, nodes: {} })).toMatchObject({
      ok: false,
    });
    expect(resolveInput({ p: 'job.input.toString' }, { jobInput: {}, nodes: {} })).toMatchObject({
      ok: false,
    });
  });

  it('上游可选节点未成功：有默认值用默认值；未声明默认值 → MAPPING_UNRESOLVED（R5-I03）', () => {
    const ctx = { jobInput: {}, nodes: { opt: ok('FAILED', null) } };
    expect(resolveInput({ a: { path: 'nodes.opt.output.text', default: '（无）' } }, ctx)).toEqual({
      ok: true,
      input: { a: '（无）' },
      artifacts: [],
    });
    expect(
      resolveInput(
        { a: { path: 'nodes.opt.output.text', default: '（无）' }, b: 'nodes.opt.output.text' },
        ctx,
      ),
    ).toMatchObject({ ok: false, key: 'b' });
    expect(resolveInput({ imgs: 'nodes.opt.artifacts' }, ctx)).toMatchObject({ ok: false });
    expect(resolveInput({ imgs: { path: 'nodes.opt.artifacts', default: [] } }, ctx)).toEqual({
      ok: true,
      input: { imgs: [] },
      artifacts: [],
    });
  });
});
