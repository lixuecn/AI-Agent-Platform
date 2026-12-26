import type { AgentHealthStatus } from './governance';
import { z } from 'zod';
import { adminReasonBodySchema, adminReasonSchema } from './admin-reason';
import { PROTOCOL_ARTIFACT_TYPES, PROTOCOL_VERSION } from './agent-protocol';

/** 07 Agent Registry：能力字典、草稿字段、URL 与受限 JSON Schema 规则（前后端共用）。 */

// ───────────── 能力字典与枚举 ─────────────

/** P0 能力字典种子（REQ-001）。 */
export const CAPABILITY_SEEDS = [
  {
    id: 'text.copywrite',
    name: '文案写作',
    category: 'text',
    description: '营销文案、标题、广告语等',
  },
  {
    id: 'text.research',
    name: '资料研究',
    category: 'text',
    description: '检索与整理资料，输出研究摘要',
  },
  {
    id: 'text.analysis',
    name: '分析报告',
    category: 'text',
    description: '数据或文本分析，输出结论',
  },
  { id: 'text.review', name: '内容审校', category: 'text', description: '校对、润色与合规审查' },
  { id: 'image.generate', name: '图片生成', category: 'image', description: '根据描述生成图片' },
  { id: 'code.generate', name: '代码生成', category: 'code', description: '根据需求生成代码片段' },
] as const;

export const AGENT_CATEGORIES = ['writing', 'research', 'design', 'development', 'other'] as const;
export type AgentCategory = (typeof AGENT_CATEGORIES)[number];
export const AGENT_CATEGORY_LABELS: Record<AgentCategory, string> = {
  writing: '文案写作',
  research: '研究分析',
  design: '图片设计',
  development: '代码开发',
  other: '其他',
};

export const AGENT_PROTOCOLS = [PROTOCOL_VERSION, 'legacy-messages'] as const;
export type AgentProtocol = (typeof AGENT_PROTOCOLS)[number];
export const EXECUTION_MODES = ['sync', 'async'] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];
export const PRICE_MODES = ['free', 'fixed'] as const;
export const AGENT_VISIBILITIES = ['private', 'public'] as const;
export type AgentVisibility = (typeof AGENT_VISIBILITIES)[number];
export const DATA_POLICIES = [
  'task-input-only',
  'retain-logs-30d',
  'retain-for-improvement',
] as const;
export const DATA_POLICY_LABELS: Record<(typeof DATA_POLICIES)[number], string> = {
  'task-input-only': '仅用于本次任务，不保留',
  'retain-logs-30d': '保留调用日志 30 天用于排错',
  'retain-for-improvement': '保留数据用于改进服务',
};

/** 平台上限（待确认项 1 的假设值；异步超时见下方说明）。 */
export const AGENT_LIMITS = {
  maxConcurrency: 20,
  /** 固定报价上限（11 REQ-001；价格版本与数据库约束同样以此为准，运营字典接入前为常量） */
  maxPriceCredits: 100_000,
  syncTimeoutSeconds: 120,
  /** 异步超时的默认上限；部署可用 AGENT_ASYNC_TIMEOUT_MAX_SECONDS 调整（2026-12-25 用户决定） */
  asyncTimeoutSeconds: 3600,
  maxCapabilities: 5,
  maxTags: 10,
  schemaMaxBytes: 32 * 1024,
  schemaMaxDepth: 8,
} as const;

/** 异步超时可配置的最大值（24 小时）；运行期执行期限也以它为硬上限（13）。 */
export const ASYNC_TIMEOUT_HARD_MAX_SECONDS = 86_400;

/** 开发者注册时可用的超时上限（GET /developer/agents/limits）。 */
export interface AgentLimitsView {
  syncTimeoutMaxSeconds: number;
  asyncTimeoutMaxSeconds: number;
}

export const AGENT_STATUSES = [
  'DRAFT',
  'VERIFYING',
  'IN_REVIEW',
  'REJECTED',
  'PUBLISHED',
  'PAUSED',
  'DISABLED',
] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];
export const AGENT_STATUS_LABELS: Record<AgentStatus, string> = {
  DRAFT: '草稿',
  VERIFYING: '验证中',
  IN_REVIEW: '审核中',
  REJECTED: '已驳回',
  PUBLISHED: '已发布',
  PAUSED: '已暂停',
  DISABLED: '已禁用',
};

/** 工作草稿相对当前版本的状态：CLEAN 表示没有待发布的修改。 */
export const DRAFT_STATUSES = ['CLEAN', 'EDITING', 'VERIFYING', 'IN_REVIEW', 'REJECTED'] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];
export const DRAFT_STATUS_LABELS: Record<DraftStatus, string> = {
  CLEAN: '无待发布修改',
  EDITING: '编辑中',
  VERIFYING: '验证中',
  IN_REVIEW: '审核中',
  REJECTED: '已驳回',
};

// ───────────── 受限 JSON Schema（REQ-002.03） ─────────────

/** 允许的关键字白名单；`$id`、`$dynamicRef` 等可改变解析基址或引用远程资源的关键字不在其中。 */
const ALLOWED_KEYWORDS = new Set([
  '$schema',
  '$ref',
  '$defs',
  'definitions',
  '$comment',
  'title',
  'description',
  'default',
  'examples',
  'deprecated',
  'readOnly',
  'writeOnly',
  'type',
  'enum',
  'const',
  'properties',
  'required',
  'additionalProperties',
  'minProperties',
  'maxProperties',
  'items',
  'prefixItems',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'allOf',
  'anyOf',
  'oneOf',
  'not',
]);
export const SCHEMA_FORMAT_WHITELIST = [
  'date-time',
  'date',
  'time',
  'email',
  'uri',
  'uuid',
] as const;
const JSON_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const SCHEMA_MAP_KEYWORDS = new Set(['properties', '$defs', 'definitions']);
const SCHEMA_LIST_KEYWORDS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const SCHEMA_KEYWORDS = new Set(['items', 'not', 'additionalProperties']);
const NON_NEGATIVE_INT_KEYWORDS = new Set([
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
]);
const NUMBER_KEYWORDS = new Set([
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
]);
const PATTERN_MAX_LENGTH = 256;
const PATTERN_MAX_UNBOUNDED = 3;

/**
 * Schema pattern 的回溯安全检查（09 CR：开发者正则在平台进程内执行）。规则：
 * 不允许反向引用与环视；被可变次数重复（*、+、{n,}、{n,m} 且 m>n）的分组内不得再含可变量词或分支；
 * 固定次数 {n} 不算可变；无上限量词至多 3 个。07 注册校验与 09 运行时编译共用此规则；
 * 剩余的多项式回溯由 09 运行时的执行时限兜底。通过返回 null。
 */
export function patternSafetyIssue(pattern: string): string | null {
  const frames: { quantified: boolean; alternation: boolean }[] = [
    { quantified: false, alternation: false },
  ];
  let unbounded = 0;
  // 读取 i 处的量词：返回 [长度, 是否可变次数, 是否无上限]；不是量词返回 null
  const quantifierAt = (i: number): [number, boolean, boolean] | null => {
    const c = pattern[i];
    let q: [number, boolean, boolean];
    if (c === '*' || c === '+') q = [1, true, true];
    else if (c === '?') q = [1, true, false];
    else if (c === '{') {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
      if (!m) return null;
      const min = Number(m[1]);
      const max = m[2] === undefined ? min : m[3] === '' ? Infinity : Number(m[3]);
      q = [m[0].length, max > min, max === Infinity];
    } else return null;
    if (pattern[i + q[0]] === '?') q[0] += 1; // 惰性量词
    return q;
  };
  const noteQuantifier = (i: number): number => {
    const q = quantifierAt(i);
    if (!q) return 0;
    if (q[1]) frames[frames.length - 1]!.quantified = true;
    if (q[2]) unbounded += 1;
    return q[0];
  };
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i]!;
    if (c === '\\') {
      const n = pattern[i + 1] ?? '';
      if (/[1-9]/.test(n) || (n === 'k' && pattern[i + 2] === '<'))
        return 'pattern 不能使用反向引用';
      i += 1;
      i += noteQuantifier(i + 1);
    } else if (c === '[') {
      let j = i + 1;
      while (j < pattern.length && pattern[j] !== ']') j += pattern[j] === '\\' ? 2 : 1;
      i = j;
      i += noteQuantifier(i + 1);
    } else if (c === '(') {
      if (/^\(\?(=|!|<=|<!)/.test(pattern.slice(i))) return 'pattern 不能使用环视断言';
      frames.push({ quantified: false, alternation: false });
    } else if (c === ')') {
      const inner = frames.pop();
      if (!inner || frames.length === 0) return 'pattern 括号不匹配';
      const q = quantifierAt(i + 1);
      // 被重复的分组（? 只有 0/1 次，不会叠加回溯）；内部只有固定次数量词时不危险
      const repeats = !!q && pattern[i + 1] !== '?';
      if (repeats && (inner.quantified || inner.alternation))
        return 'pattern 中被重复的分组不能再包含可变量词或分支（可能导致灾难性回溯）';
      const parent = frames[frames.length - 1]!;
      parent.quantified ||= inner.quantified || !!q?.[1];
      parent.alternation ||= inner.alternation;
      if (q) {
        if (q[2]) unbounded += 1;
        i += q[0];
      }
    } else if (c === '|') frames[frames.length - 1]!.alternation = true;
    else i += noteQuantifier(i + 1);
    if (unbounded > PATTERN_MAX_UNBOUNDED)
      return `pattern 至多包含 ${PATTERN_MAX_UNBOUNDED} 个无上限量词（*、+、{n,}）`;
  }
  return null;
}
/** 唯一支持的方言（服务端用 Ajv 2020-12 编译）。 */
export const SUPPORTED_SCHEMA_DIALECT = 'https://json-schema.org/draft/2020-12/schema';

export interface SchemaIssue {
  /** 相对 Schema 根的路径，如 `properties.prompt.format`。 */
  path: string;
  message: string;
}

/**
 * 把 URI 片段形式的 JSON Pointer 规范化：先对整个片段做一次百分号解码，再按 `/` 分段并处理
 * `~1`、`~0`，最后按 JSON Pointer 重新转义。非法百分号编码或波浪号转义返回 null。
 */
function normalizePointer(ref: string): string | null {
  let fragment: string;
  try {
    fragment = decodeURIComponent(ref.slice(1));
  } catch {
    return null;
  }
  if (fragment === '') return '#';
  if (!fragment.startsWith('/')) return null;
  const segments = fragment.slice(1).split('/');
  if (segments.some((seg) => /~(?![01])/.test(seg))) return null;
  return (
    '#' +
    segments
      .map((seg) => seg.replaceAll('~1', '/').replaceAll('~0', '~'))
      .map((key) => '/' + key.replaceAll('~', '~0').replaceAll('/', '~1'))
      .join('')
  );
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * 校验受限 JSON Schema 子集：根必须是 object；`$ref` 只能指向本文档（`#` 开头）；
 * 关键字白名单、format 白名单、深度 ≤ 8、序列化大小 ≤ 32 KB；逐个关键字检查取值类型。
 * 返回问题列表，空数组表示通过。
 */
export function validateRestrictedJsonSchema(schema: unknown): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  if (!isPlainObject(schema)) return [{ path: '', message: 'Schema 必须是 JSON 对象' }];
  let size: number;
  try {
    size = new TextEncoder().encode(JSON.stringify(schema)).length;
  } catch {
    return [{ path: '', message: 'Schema 无法序列化为 JSON' }];
  }
  if (size > AGENT_LIMITS.schemaMaxBytes)
    return [{ path: '', message: `Schema 不能超过 ${AGENT_LIMITS.schemaMaxBytes / 1024} KB` }];
  if (schema.type !== 'object')
    issues.push({ path: 'type', message: '根 Schema 的 type 必须是 object' });

  const join = (base: string, key: string | number) => (base ? `${base}.${key}` : String(key));
  const escapePointer = (key: string | number) =>
    String(key).replaceAll('~', '~0').replaceAll('/', '~1');
  /** 经过关键字检查的子 Schema 位置（JSON Pointer），$ref 只能指向这些位置。 */
  const schemaPointers = new Set<string>();
  const refs: { at: string; ref: string }[] = [];

  const visit = (node: unknown, path: string, depth: number, pointer = '#'): void => {
    if (issues.length >= 20) return; // 问题过多时截断，避免超长响应
    schemaPointers.add(pointer);
    if (typeof node === 'boolean') return; // true/false 是合法 Schema
    if (!isPlainObject(node)) {
      issues.push({ path, message: '子 Schema 必须是对象或布尔值' });
      return;
    }
    if (depth > AGENT_LIMITS.schemaMaxDepth) {
      issues.push({ path, message: `Schema 嵌套深度不能超过 ${AGENT_LIMITS.schemaMaxDepth} 层` });
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      const at = join(path, key);
      if (!ALLOWED_KEYWORDS.has(key)) {
        issues.push({ path: at, message: `不支持的关键字 ${key}` });
        continue;
      }
      if (key === '$ref') {
        if (typeof value !== 'string' || !value.startsWith('#'))
          issues.push({ path: at, message: '$ref 只能引用本文档内的定义（以 #/ 开头）' });
        else refs.push({ at, ref: value });
      } else if (key === '$schema') {
        if (value !== SUPPORTED_SCHEMA_DIALECT)
          issues.push({ path: at, message: `$schema 只支持 ${SUPPORTED_SCHEMA_DIALECT}` });
      } else if (key === 'examples') {
        if (!Array.isArray(value)) issues.push({ path: at, message: 'examples 必须是数组' });
      } else if (key === '$comment' || key === 'title' || key === 'description') {
        if (typeof value !== 'string') issues.push({ path: at, message: `${key} 必须是字符串` });
      } else if (key === 'format') {
        if (!(SCHEMA_FORMAT_WHITELIST as readonly unknown[]).includes(value))
          issues.push({
            path: at,
            message: `format 只允许 ${SCHEMA_FORMAT_WHITELIST.join('、')}`,
          });
      } else if (key === 'type') {
        const types = Array.isArray(value) ? value : [value];
        if (
          types.length === 0 ||
          !types.every((t) => typeof t === 'string' && JSON_TYPES.has(t)) ||
          new Set(types).size !== types.length
        )
          issues.push({ path: at, message: 'type 取值不合法（不能为空或重复）' });
      } else if (key === 'required') {
        if (
          !Array.isArray(value) ||
          !value.every((v) => typeof v === 'string') ||
          new Set(value).size !== value.length
        )
          issues.push({ path: at, message: 'required 必须是不重复的字符串数组' });
      } else if (key === 'enum') {
        if (!Array.isArray(value) || value.length === 0)
          issues.push({ path: at, message: 'enum 必须是非空数组' });
      } else if (key === 'pattern') {
        if (typeof value !== 'string' || value.length > PATTERN_MAX_LENGTH) {
          issues.push({
            path: at,
            message: `pattern 必须是不超过 ${PATTERN_MAX_LENGTH} 个字符的字符串`,
          });
        } else {
          try {
            new RegExp(value, 'u');
            const unsafe = patternSafetyIssue(value);
            if (unsafe) issues.push({ path: at, message: unsafe });
          } catch {
            issues.push({ path: at, message: 'pattern 不是合法的正则表达式' });
          }
        }
      } else if (NON_NEGATIVE_INT_KEYWORDS.has(key)) {
        if (!Number.isInteger(value) || (value as number) < 0)
          issues.push({ path: at, message: `${key} 必须是非负整数` });
      } else if (NUMBER_KEYWORDS.has(key)) {
        if (
          typeof value !== 'number' ||
          !Number.isFinite(value) ||
          (key === 'multipleOf' && value <= 0)
        )
          issues.push({ path: at, message: `${key} 必须是有效数字` });
      } else if (
        key === 'uniqueItems' ||
        key === 'deprecated' ||
        key === 'readOnly' ||
        key === 'writeOnly'
      ) {
        if (typeof value !== 'boolean') issues.push({ path: at, message: `${key} 必须是布尔值` });
      } else if (SCHEMA_MAP_KEYWORDS.has(key)) {
        if (!isPlainObject(value)) issues.push({ path: at, message: `${key} 必须是对象` });
        else
          for (const [k, sub] of Object.entries(value))
            visit(sub, join(at, k), depth + 1, `${pointer}/${key}/${escapePointer(k)}`);
      } else if (SCHEMA_LIST_KEYWORDS.has(key)) {
        if (!Array.isArray(value) || value.length === 0)
          issues.push({ path: at, message: `${key} 必须是非空数组` });
        else
          value.forEach((sub, i) => visit(sub, join(at, i), depth + 1, `${pointer}/${key}/${i}`));
      } else if (SCHEMA_KEYWORDS.has(key)) {
        visit(value, at, depth + 1, `${pointer}/${key}`);
      }
      // default、examples、const 为任意 JSON 值
    }
  };
  visit(schema, '', 1);
  for (const { at, ref } of refs) {
    if (issues.length >= 20) break;
    const pointer = normalizePointer(ref);
    if (pointer === null || !schemaPointers.has(pointer))
      issues.push({ path: at, message: `$ref 指向的位置不存在或不是子 Schema：${ref}` });
  }
  return issues;
}

/** 输入、输出 Schema 的默认模板（与 05 示例服务的能力一致）。 */
export const DEFAULT_INPUT_SCHEMA = {
  type: 'object',
  required: ['prompt'],
  properties: { prompt: { type: 'string', minLength: 1, maxLength: 4000 } },
  additionalProperties: false,
};
export const DEFAULT_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['text', 'artifacts'],
  properties: {
    text: { type: 'string' },
    artifacts: { type: 'array', maxItems: 20 },
  },
};

// ───────────── URL 规则（REQ-002.02） ─────────────

/** 查询参数中疑似携带凭据的键名：键名转小写并去掉 `-`、`_`、`.`、空白后比较。 */
const CREDENTIAL_QUERY_KEYS = new Set([
  'key',
  'pwd',
  'auth',
  'authorization',
  'sig',
  'jwt',
  'bearer',
  'session',
  'sessionid',
]);
const CREDENTIAL_QUERY_SUFFIX = /(token|secret|password|passwd|apikey|signature|credentials?)$/;

export function isCredentialQueryKey(key: string): boolean {
  const k = key.toLowerCase().replace(/[-_.\s]/g, '');
  return CREDENTIAL_QUERY_KEYS.has(k) || CREDENTIAL_QUERY_SUFFIX.test(k);
}

/** 生产模式拒绝的内网主机名后缀。 */
const PRIVATE_HOST_SUFFIXES = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home.arpa'];

/**
 * 生产模式只允许公网域名：拒绝 IP 字面量（URL 解析已把 0x7f.1 等写法规范化为点分十进制，
 * IPv6 以 `[` 开头）、单标签主机名与内网后缀。DNS 解析结果的私网检查由 08/09 出站时负责。
 */
function privateHostReason(hostname: string): string | null {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  if (h.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(h))
    return '生产模式不支持 IP 地址，请使用公网域名';
  if (!h.includes('.')) return '生产模式不支持单标签或内网主机名';
  if (PRIVATE_HOST_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`)))
    return '生产模式不支持内网主机名';
  return null;
}

export const TASK_ID_PLACEHOLDER = '{externalTaskId}';
/** 校验模板时替换占位符用的样例值（合法的路径与主机名字符）。 */
const PLACEHOLDER_SENTINEL = 'externaltaskid7f3a9c';

/** 解析 Endpoint 地址；返回错误信息或 URL 对象。模板中的占位符先替换为样例值再解析。 */
export function checkEndpointUrl(
  raw: string,
  opts: { allowInsecure: boolean; template?: boolean },
): string | URL {
  let candidate = raw;
  if (opts.template) {
    const placeholders = raw.match(/\{[^}]*\}/g) ?? [];
    if (placeholders.length !== 1 || placeholders[0] !== TASK_ID_PLACEHOLDER)
      return `模板必须且只能包含一个 ${TASK_ID_PLACEHOLDER} 占位符`;
    candidate = raw.replace(TASK_ID_PLACEHOLDER, PLACEHOLDER_SENTINEL);
    if (/[{}]/.test(candidate)) return '模板只能包含占位符本身的花括号';
  } else if (/[{}]/.test(raw)) {
    return '地址不能包含占位符';
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return '地址格式不正确';
  }
  if (url.protocol !== 'https:' && !(opts.allowInsecure && url.protocol === 'http:'))
    return opts.allowInsecure ? '只支持 http 或 https 地址' : '只支持 https 地址';
  if (url.username || url.password) return '地址不能包含用户名或密码';
  if (url.hash) return '地址不能包含 # 片段';
  if (opts.template) {
    // 占位符只能在路径中：替换后主机、查询参数里都不能出现它，且路径中恰好出现一次
    const inPath = url.pathname.split(PLACEHOLDER_SENTINEL).length - 1;
    if (
      inPath !== 1 ||
      url.host.includes(PLACEHOLDER_SENTINEL) ||
      url.search.includes(PLACEHOLDER_SENTINEL)
    )
      return `${TASK_ID_PLACEHOLDER} 只能出现在路径中`;
  }
  // 生产模式只允许默认端口 443（URL 对默认端口返回空字符串）
  if (!opts.allowInsecure && url.port !== '') return '只允许默认端口 443';
  if (!opts.allowInsecure) {
    const reason = privateHostReason(url.hostname);
    if (reason) return reason;
  }
  for (const key of url.searchParams.keys())
    if (isCredentialQueryKey(key)) return `查询参数不能携带凭据（${key}）`;
  return url;
}

// ───────────── 草稿 Schema（REQ-002.01） ─────────────

const chars = (min: number, max: number, label: string) =>
  z
    .string()
    .trim()
    .refine(
      (v) => [...v].length >= min,
      min === 1 ? `${label}不能为空` : `${label}至少 ${min} 个字符`,
    )
    .refine((v) => [...v].length <= max, `${label}最多 ${max} 个字符`);

const jsonSchemaField = z.unknown().superRefine((value, ctx) => {
  for (const issue of validateRestrictedJsonSchema(value))
    ctx.addIssue({
      code: 'custom',
      message: issue.message,
      path: issue.path ? issue.path.split('.') : [],
    });
});

function draftFields(allowInsecure: boolean, asyncTimeoutMax: number) {
  const url = (template: boolean) =>
    z
      .string()
      .trim()
      .max(2048, '地址最多 2048 个字符')
      .superRefine((v, ctx) => {
        const r = checkEndpointUrl(v, { allowInsecure, template });
        if (typeof r === 'string') ctx.addIssue({ code: 'custom', message: r });
      });
  return {
    name: chars(1, 60, '名称'),
    description: chars(1, 2000, '描述'),
    authorBio: chars(0, 500, '作者简介').optional(),
    category: z.enum(AGENT_CATEGORIES, '请选择分类'),
    tags: z
      .array(chars(1, 20, '标签'))
      .max(AGENT_LIMITS.maxTags, `标签最多 ${AGENT_LIMITS.maxTags} 个`)
      .refine((v) => new Set(v.map((t) => t.toLowerCase())).size === v.length, '标签不能重复'),
    capabilityIds: z
      .array(z.string().regex(/^[a-z]+(\.[a-z_]+)+$/, '能力 ID 格式不正确'))
      .min(1, '至少选择 1 个能力')
      .max(AGENT_LIMITS.maxCapabilities, `能力最多 ${AGENT_LIMITS.maxCapabilities} 个`)
      .refine((v) => new Set(v).size === v.length, '能力不能重复'),
    type: z.literal('external'),
    protocolVersion: z.enum(AGENT_PROTOCOLS, '协议版本不正确'),
    executionMode: z.enum(EXECUTION_MODES, '请选择执行模式'),
    executeUrl: url(false),
    healthUrl: url(false),
    statusUrlTemplate: url(true).optional(),
    cancelUrlTemplate: url(true).optional(),
    authType: z.literal('bearer', 'P0 只支持 bearer 认证'),
    inputSchema: jsonSchemaField,
    outputSchema: jsonSchemaField,
    priceMode: z.enum(PRICE_MODES, '请选择报价方式'),
    priceCredits: z
      .number()
      .int('积分必须是整数')
      .min(0)
      .max(AGENT_LIMITS.maxPriceCredits, `不能超过 ${AGENT_LIMITS.maxPriceCredits}`)
      .optional(),
    maxConcurrency: z
      .number()
      .int('必须是整数')
      .min(1, '至少为 1')
      .max(AGENT_LIMITS.maxConcurrency, `不能超过 ${AGENT_LIMITS.maxConcurrency}`),
    timeoutSeconds: z
      .number()
      .int('必须是整数')
      .min(1, '至少 1 秒')
      .max(asyncTimeoutMax, `不能超过 ${asyncTimeoutMax} 秒`),
    autoAccept: z.literal(true, 'P0 固定为自动接单'),
    visibility: z.enum(AGENT_VISIBILITIES, '请选择可见性'),
    idempotencySupported: z.boolean(),
    /** 20：允许把服务方推送的流式片段展示给任务所有者（仅异步；随版本冻结并经审核） */
    streamingAllowed: z.boolean().optional(),
    dataPolicy: z.enum(DATA_POLICIES, '请选择数据声明'),
    dataPolicyNote: chars(0, 500, '数据说明').optional(),
    allowedArtifactTypes: z
      .array(z.enum(PROTOCOL_ARTIFACT_TYPES))
      .max(PROTOCOL_ARTIFACT_TYPES.length)
      .refine((v) => new Set(v).size === v.length, '产物类型不能重复'),
  };
}

type DraftShape = ReturnType<typeof draftFields>;
export type AgentDraft = z.output<z.ZodObject<DraftShape>>;
export type AgentDraftInput = Partial<z.input<z.ZodObject<DraftShape>>>;

/** 字段之间的规则；`complete` 为 false 时（草稿保存）只在相关字段都存在时检查。 */
function crossFieldRules(d: Partial<AgentDraft>, ctx: z.RefinementCtx, complete: boolean): void {
  const issue = (path: string, message: string) =>
    ctx.addIssue({ code: 'custom', path: [path], message });
  if (d.protocolVersion === 'legacy-messages' && d.executionMode === 'async')
    issue('executionMode', 'legacy-messages 只支持同步模式');
  if (d.executionMode === 'async' && complete && !d.statusUrlTemplate)
    issue('statusUrlTemplate', '异步模式必须填写状态查询地址');
  if (d.executionMode === 'sync' && d.statusUrlTemplate)
    issue('statusUrlTemplate', '同步模式不需要状态查询地址');
  if (d.executionMode === 'sync' && d.streamingAllowed)
    issue('streamingAllowed', '流式片段只适用于异步模式（通过签名回调推送）');
  if (d.priceMode === 'fixed' && (d.priceCredits === undefined || d.priceCredits < 1)) {
    if (complete || d.priceCredits !== undefined) issue('priceCredits', '固定报价至少 1 积分');
  }
  if (d.priceMode === 'free' && d.priceCredits !== undefined && d.priceCredits !== 0)
    issue('priceCredits', '免费服务不能设置积分');
  if (
    d.executionMode === 'sync' &&
    d.timeoutSeconds !== undefined &&
    d.timeoutSeconds > AGENT_LIMITS.syncTimeoutSeconds
  )
    issue('timeoutSeconds', `同步模式超时不能超过 ${AGENT_LIMITS.syncTimeoutSeconds} 秒`);
  // 健康、状态、取消地址与执行地址同一主机
  const hostOf = (v: string | undefined, template = false) => {
    if (!v) return undefined;
    try {
      return new URL(template ? v.replace(TASK_ID_PLACEHOLDER, 'task_1') : v).host.toLowerCase();
    } catch {
      return undefined;
    }
  };
  const host = hostOf(d.executeUrl);
  if (host) {
    const others: [string, string | undefined][] = [
      ['healthUrl', hostOf(d.healthUrl)],
      ['statusUrlTemplate', hostOf(d.statusUrlTemplate, true)],
      ['cancelUrlTemplate', hostOf(d.cancelUrlTemplate, true)],
    ];
    for (const [path, h] of others) if (h && h !== host) issue(path, '必须与执行地址使用同一主机');
  }
}

/** 按配置创建草稿 Schema：partial 用于草稿保存，complete 用于提交审核与版本冻结。 */
export function createAgentDraftSchemas(opts: {
  allowInsecureEndpoints: boolean;
  /** 部署允许的异步超时上限，默认 AGENT_LIMITS.asyncTimeoutSeconds，不超过 24 小时 */
  asyncTimeoutMaxSeconds?: number;
}) {
  const asyncMax = Math.min(
    opts.asyncTimeoutMaxSeconds ?? AGENT_LIMITS.asyncTimeoutSeconds,
    ASYNC_TIMEOUT_HARD_MAX_SECONDS,
  );
  const shape = draftFields(opts.allowInsecureEndpoints, asyncMax);
  const base = z.object(shape);
  return {
    partial: base
      .partial()
      .strict()
      .superRefine((d, ctx) => crossFieldRules(d, ctx, false)),
    complete: base.strict().superRefine((d, ctx) => crossFieldRules(d, ctx, true)),
  };
}

/** 草稿新建与修改时的默认值（固定字段 + 推荐值）。 */
export const AGENT_DRAFT_DEFAULTS = {
  type: 'external',
  protocolVersion: PROTOCOL_VERSION,
  executionMode: 'sync',
  authType: 'bearer',
  autoAccept: true,
  priceMode: 'free',
  maxConcurrency: 5,
  timeoutSeconds: 60,
  visibility: 'public',
  idempotencySupported: true,
  dataPolicy: 'task-input-only',
  tags: [],
  allowedArtifactTypes: ['text'],
  inputSchema: DEFAULT_INPUT_SCHEMA,
  outputSchema: DEFAULT_OUTPUT_SCHEMA,
} as const satisfies AgentDraftInput;

// ───────────── 接口 DTO ─────────────

export const createAgentSchema = z.object({ draft: z.record(z.string(), z.unknown()) });
export const updateAgentSchema = z.object({
  /** 读取时的草稿版本，与当前不一致返回 409（防止并发或旧页面覆盖）。 */
  draftRevision: z.number().int().min(1),
  draft: z.record(z.string(), z.unknown()),
});
export const agentRevisionSchema = z.object({ draftRevision: z.number().int().min(1) });
export const agentReviewSchema = z.object({
  draftRevision: z.number().int().min(1),
  /** 审核者看到的提交轮次：驳回后原样重新提交会产生新轮次，旧页面的审核请求返回 409。 */
  reviewRound: z.number().int().min(1),
  /** 审核意见（开发者可见），同时作为审计理由（18 REQ-001：5–500 字符） */
  note: adminReasonSchema,
});
export const agentRejectSchema = z.object({
  draftRevision: z.number().int().min(1),
  reviewRound: z.number().int().min(1),
  note: adminReasonSchema,
});
export const reviewQueueQuerySchema = z.object({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
});
export type ReviewQueueQuery = z.infer<typeof reviewQueueQuerySchema>;

export const agentDisableSchema = adminReasonBodySchema;
/** 解除禁用同样需要理由（18 REQ-001） */
export const agentEnableSchema = adminReasonBodySchema;

/** 提交审核未满足的前置条件（REQ-003.02）。 */
export const PUBLISH_BLOCKERS = [
  'DRAFT_INCOMPLETE',
  'OWNERSHIP_NOT_VERIFIED',
  'OWNERSHIP_EXPIRED',
  'CREDENTIAL_MISSING',
  'INTERFACE_TEST_MISSING',
  'INTERFACE_TEST_FAILED',
  'INTERFACE_TEST_PENDING',
  'INTERFACE_TEST_EXPIRED',
  'INTERFACE_TEST_OUTDATED',
  'INTERFACE_TEST_CREDENTIAL_CHANGED',
  'DEVELOPER_INACTIVE',
] as const;
export type PublishBlocker = (typeof PUBLISH_BLOCKERS)[number];
export const PUBLISH_BLOCKER_LABELS: Record<PublishBlocker, string> = {
  DRAFT_INCOMPLETE: '草稿字段不完整或不合法',
  OWNERSHIP_NOT_VERIFIED: '尚未完成域名归属验证',
  OWNERSHIP_EXPIRED: '域名归属验证已超过 180 天，请重新验证',
  CREDENTIAL_MISSING: '尚未配置服务访问凭据',
  INTERFACE_TEST_MISSING: '尚未进行接口测试',
  INTERFACE_TEST_FAILED: '最近一次接口测试未通过',
  INTERFACE_TEST_PENDING: '接口测试的端到端结果仍在等待中',
  INTERFACE_TEST_EXPIRED: '接口测试已超过 24 小时，请重新测试',
  INTERFACE_TEST_OUTDATED: '草稿在接口测试后有修改，请重新测试',
  INTERFACE_TEST_CREDENTIAL_CHANGED: '服务凭据在接口测试后已更换或撤销，请重新测试',
  DEVELOPER_INACTIVE: '开发者身份无效',
};

export interface PublishCheckItem {
  code: PublishBlocker;
  message: string;
  /** DRAFT_INCOMPLETE 时的字段问题。 */
  fields?: { path: string; message: string }[];
}

/** 可执行判定失败原因（REQ-006）。 */
export const EXECUTABLE_REASONS = [
  'NOT_FOUND',
  'NOT_PUBLISHED',
  'PAUSED',
  'DISABLED',
  'PRIVATE',
  'OFFLINE',
  'DEVELOPER_INACTIVE',
  /** 08：版本引用的服务凭据缺失或已撤销。 */
  'CREDENTIAL_REVOKED',
] as const;
export type ExecutableReason = (typeof EXECUTABLE_REASONS)[number];
/** 不可执行原因的用户文案（13 报价与受理、16 重做共用） */
export const EXECUTABLE_REASON_LABELS: Record<ExecutableReason, string> = {
  NOT_FOUND: '服务不存在',
  NOT_PUBLISHED: '服务未发布',
  PAUSED: '服务已暂停',
  DISABLED: '服务已被禁用',
  PRIVATE: '服务未公开',
  OFFLINE: '服务当前离线',
  DEVELOPER_INACTIVE: '服务方身份已失效',
  CREDENTIAL_REVOKED: '服务凭据不可用',
};

export interface CapabilityView {
  id: string;
  name: string;
  category: string;
  description: string;
}

export interface AgentVersionView {
  id: string;
  version: number;
  status: 'ACTIVE' | 'SUPERSEDED';
  protocolVersion: AgentProtocol;
  executionMode: ExecutionMode;
  snapshot: AgentDraft;
  publishedAt: string;
}

export interface AgentSummaryView {
  id: string;
  name: string;
  status: AgentStatus;
  draftStatus: DraftStatus;
  visibility: AgentVisibility | null;
  currentVersion: number | null;
  /** 健康状态由 10 提供，接入前为 UNKNOWN。 */
  health: AgentHealthStatus;
  updatedAt: string;
}

/** 18 DES-002：审核详情附加信息（只给审核人） */
export interface AgentReviewExtras {
  /** 与当前发布版本相比变化的草稿字段（首次发布时 baseVersion 与 changedFields 为 null） */
  reviewDiff: { baseVersion: number | null; changedFields: string[] | null };
  /** 最近一次契约测试（09）；current：针对当前草稿版本且所用凭据仍是当前凭据 */
  latestTest: { passed: boolean; at: string; draftRevision: number; current: boolean } | null;
  /** 18 第二批 CR I-03：提交服务的开发者身份 */
  developer: { id: string; displayName: string | null; status: string | null };
  /** 草稿执行地址主机的归属验证状态（08）；主机无效时 host 为 null */
  ownership: { host: string | null; state: 'VERIFIED' | 'EXPIRED' | 'NONE' };
}

export interface AgentDetailView extends AgentSummaryView {
  draft: AgentDraftInput;
  draftRevision: number;
  /** 提交审核的轮次（审核接口需回传）。 */
  reviewRound: number;
  reviewNote: string | null;
  disabledReason: string | null;
  versions: AgentVersionView[];
  /** 当前未满足的提交审核前置条件；空数组表示可以提交。 */
  publishBlockers: PublishCheckItem[];
}

/** 审核只展示必要材料。地址仅提供主机名，不返回原始草稿或历史版本。 */
export interface AdminAgentDetail
  extends
    AgentReviewExtras,
    Pick<
      AgentDetailView,
      | 'id'
      | 'name'
      | 'status'
      | 'draftStatus'
      | 'health'
      | 'currentVersion'
      | 'draftRevision'
      | 'reviewRound'
      | 'reviewNote'
      | 'disabledReason'
    > {
  materials: Pick<
    AgentDraftInput,
    | 'description'
    | 'category'
    | 'capabilityIds'
    | 'protocolVersion'
    | 'executionMode'
    | 'priceMode'
    | 'priceCredits'
    | 'dataPolicy'
    | 'dataPolicyNote'
    | 'inputSchema'
    | 'outputSchema'
  >;
  healthHost: string | null;
  publishBlockers: Pick<PublishCheckItem, 'code' | 'message'>[];
  otherOwnershipClaims: number;
}
