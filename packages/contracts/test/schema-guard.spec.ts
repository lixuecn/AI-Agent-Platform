import { describe, expect, it } from 'vitest';
import {
  createAgentDraftSchemas,
  patternSafetyIssue,
  validateRestrictedJsonSchema,
} from '../src/registry';

const v = validateRestrictedJsonSchema;
const nest = (depth: number): Record<string, unknown> =>
  depth === 0 ? { type: 'string' } : { type: 'object', properties: { a: nest(depth - 1) } };

describe('07 REQ-002.03 受限 JSON Schema', () => {
  it('合法 Schema 通过（含本地 $ref、$defs、组合关键字）', () => {
    expect(
      v({
        type: 'object',
        required: ['prompt'],
        properties: {
          prompt: { type: 'string', minLength: 1, maxLength: 4000, pattern: '^[^<>]*$' },
          size: { enum: ['512x512', '1024x1024'] },
          when: { type: 'string', format: 'date-time' },
          style: { $ref: '#/$defs/style' },
          tags: { type: 'array', items: { type: 'string' }, maxItems: 5, uniqueItems: true },
          seed: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }] },
        },
        $defs: { style: { type: 'string' } },
        additionalProperties: false,
      }),
    ).toEqual([]);
  });

  it('拒绝远程 $ref、$dynamicRef、$id 与非白名单 format，并给出路径', () => {
    expect(
      v({
        type: 'object',
        properties: {
          a: { $ref: 'https://evil.example.com/s.json' },
          b: { $dynamicRef: '#meta' },
          c: { type: 'string', format: 'regex' },
        },
        $id: 'https://evil.example.com/',
      }).map((i) => i.path),
    ).toEqual(['properties.a.$ref', 'properties.b.$dynamicRef', 'properties.c.format', '$id']);
  });

  it('根必须是 object；深度 ≤ 8；大小 ≤ 32 KB', () => {
    expect(v({ type: 'string' })[0]!.path).toBe('type');
    expect(v([])[0]!.message).toContain('JSON 对象');
    expect(v(nest(7))).toEqual([]); // 根 + 7 层 = 8 层
    expect(v(nest(8)).some((i) => i.message.includes('深度'))).toBe(true);
    const huge = {
      type: 'object',
      properties: Object.fromEntries(
        Array.from({ length: 2000 }, (_, i) => [`field_${i}`, { type: 'string' }]),
      ),
    };
    expect(v(huge)[0]!.message).toContain('32 KB');
  });

  it('关键字取值类型错误与非法正则被拒绝', () => {
    const issues = v({
      type: 'object',
      required: 'prompt',
      properties: {
        a: { type: 'text' },
        b: { type: 'string', minLength: -1 },
        c: { type: 'string', pattern: '(' },
        d: { anyOf: [] },
        e: 'not-a-schema',
      },
    }).map((i) => i.path);
    expect(issues).toEqual([
      'required',
      'properties.a.type',
      'properties.b.minLength',
      'properties.c.pattern',
      'properties.d.anyOf',
      'properties.e',
    ]);
  });

  it('09 CR：可能灾难性回溯的 pattern 被拒绝，常见安全写法通过', () => {
    for (const ok of [
      '^[^<>]*$',
      '^[a-z0-9_-]{3,32}$',
      '^\\d{4}-\\d{2}-\\d{2}$',
      '^(?:https?)://[^\\s]+$',
      '^[a-z]+@[a-z]+\\.[a-z]+$',
      '^(ab){2}$',
      '^(?<year>\\d{4})$',
      '^(a|b)?c$',
      '^([0-9]{2}-){2}[0-9]{4}$',
      '^[A-Z]{2}(-[0-9]{3}){1,3}$',
    ])
      expect([ok, patternSafetyIssue(ok)]).toEqual([ok, null]);
    for (const bad of [
      '^(a+)+$',
      '^(a|aa)*$',
      '^(\\w+\\s?)*$',
      '^(.*a){2,}$',
      '(a)\\1',
      '(?<n>a)\\k<n>',
      '^(?=a)a$',
      '^(?<!a)b$',
      '^a*a*a*a*$',
      '^([a-z]{1,5})+$',
      '^(a|a){30}b$',
    ])
      expect([bad, patternSafetyIssue(bad)]).not.toEqual([bad, null]);
    expect(
      v({ type: 'object', properties: { a: { type: 'string', pattern: '^(a+)+$' } } }).map(
        (i) => i.path,
      ),
    ).toEqual(['properties.a.pattern']);
  });

  it('草稿保存时 Schema 问题映射到 inputSchema.* 字段路径', () => {
    const { partial } = createAgentDraftSchemas({ allowInsecureEndpoints: false });
    const r = partial.safeParse({
      inputSchema: { type: 'object', properties: { x: { $ref: 'http://x/y' } } },
    });
    expect(r.error?.issues.map((i) => i.path.join('.'))).toEqual(['inputSchema.properties.x.$ref']);
  });
});

describe('07 CR 回归：$ref 必须解析到经过检查的子 Schema', () => {
  const base = (extra: Record<string, unknown>) => ({ type: 'object', ...extra });
  it('悬空引用与指向 default/enum 等数据的引用被拒绝', () => {
    expect(
      validateRestrictedJsonSchema(base({ properties: { a: { $ref: '#/$defs/missing' } } })),
    ).toEqual([expect.objectContaining({ path: 'properties.a.$ref' })]);
    expect(
      validateRestrictedJsonSchema(
        base({ default: { type: 'string' }, properties: { a: { $ref: '#/default' } } }),
      ),
    ).toHaveLength(1);
    expect(
      validateRestrictedJsonSchema(base({ properties: { a: { $ref: 'other#' } } })),
    ).toHaveLength(1);
  });
  it('指向 $defs、properties、数组项、根的引用通过（含转义与百分号编码）', () => {
    expect(
      validateRestrictedJsonSchema(
        base({
          $defs: { 'a/b': { type: 'string' }, 'c d': { type: 'number' } },
          properties: {
            x: { $ref: '#/$defs/a~1b' },
            y: { $ref: '#/$defs/c%20d' },
            z: { anyOf: [{ type: 'null' }, { $ref: '#' }] },
            w: { $ref: '#/properties/z/anyOf/0' },
          },
        }),
      ),
    ).toEqual([]);
  });

  it('%2F 先解码再分段：不能借同名节点引用未经检查的 default；非法编码与转义被拒绝', () => {
    const schema = base({
      $defs: { 'a/default': { type: 'string' }, a: { default: { format: 'unlisted' } } },
      properties: { x: { $ref: '#/$defs/a%2Fdefault' } },
    });
    expect(validateRestrictedJsonSchema(schema)).toEqual([
      expect.objectContaining({ path: 'properties.x.$ref' }),
    ]);
    expect(
      validateRestrictedJsonSchema(
        base({ $defs: { a: { type: 'string' } }, properties: { x: { $ref: '#/$defs/%E0%A4%A' } } }),
      ),
    ).toHaveLength(1);
    expect(
      validateRestrictedJsonSchema(
        base({ $defs: { a: { type: 'string' } }, properties: { x: { $ref: '#/$defs/a~2' } } }),
      ),
    ).toHaveLength(1);
  });

  it('required/type 不能重复、examples 必须是数组、$schema 只支持 2020-12', () => {
    const paths = (x: unknown) => validateRestrictedJsonSchema(x).map((i) => i.path);
    expect(paths(base({ required: ['prompt', 'prompt'] }))).toEqual(['required']);
    expect(paths(base({ properties: { a: { type: ['string', 'string'] } } }))).toEqual([
      'properties.a.type',
    ]);
    expect(paths(base({ examples: 'x' }))).toEqual(['examples']);
    expect(paths(base({ $schema: 'http://json-schema.org/draft-07/schema#' }))).toEqual([
      '$schema',
    ]);
    expect(paths(base({ $schema: 'https://json-schema.org/draft/2020-12/schema' }))).toEqual([]);
  });
});
