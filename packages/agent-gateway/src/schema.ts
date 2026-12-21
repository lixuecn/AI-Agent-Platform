import vm from 'node:vm';
import { patternSafetyIssue } from '@agent-studio/contracts';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';

/** 单次校验内全部正则执行的时间预算：超出即中断（V8 可中断正则回溯），按校验失败处理。 */
export const SCHEMA_REGEX_BUDGET_MS = 200;

/**
 * 开发者正则在独立 vm 上下文中执行，带超时（09 CR）：静态规则（与 07 注册校验共用 patternSafetyIssue）
 * 先拒绝明显危险的写法，剩余的多项式回溯由执行时限兜底，不会长时间阻塞事件循环。
 */
const regexContext = vm.createContext(Object.create(null) as object);
let regexDeadline = 0;

class SchemaRegexTimeout extends Error {}

const safeRegExp = Object.assign(
  (pattern: string, flags: string) => {
    const issue = patternSafetyIssue(pattern);
    if (issue) throw new Error(issue);
    const ctx = regexContext as Record<string, unknown>;
    ctx.__p = pattern;
    ctx.__f = flags;
    const re = vm.runInContext('new RegExp(__p, __f)', regexContext) as RegExp;
    return {
      // Ajv 以 toString() 作为正则在作用域中的去重键：必须与原生 RegExp 一致，否则不同 pattern 会互相串用
      toString: () => re.toString(),
      test(s: string): boolean {
        const left = regexDeadline - Date.now();
        if (left <= 0) throw new SchemaRegexTimeout();
        ctx.__re = re;
        ctx.__s = s;
        try {
          return vm.runInContext('__re.test(__s)', regexContext, {
            timeout: Math.max(1, Math.ceil(left)),
          }) as boolean;
        } catch (err) {
          if ((err as { code?: string }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT')
            throw new SchemaRegexTimeout();
          throw err;
        } finally {
          ctx.__s = undefined;
        }
      },
    };
  },
  { code: 'new RegExp' },
);

/**
 * 运行时 JSON Schema 校验（与 07 schema-compile 相同配置：2020-12、不加载外部引用、不校验 format 取值）。
 * 编译结果按 Schema 内容缓存，上限 200 条。
 */
const ajv = new Ajv2020({
  strict: false,
  validateFormats: false,
  allErrors: true,
  code: { regExp: safeRegExp },
});
const cache = new Map<string, ValidateFunction>();
const MAX_CACHE = 200;

function compile(schema: unknown): ValidateFunction {
  const key = JSON.stringify(schema);
  const hit = cache.get(key);
  if (hit) return hit;
  const fn = ajv.compile(schema as object);
  ajv.removeSchema(schema as object);
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value!);
  cache.set(key, fn);
  return fn;
}

/** 返回前 3 条问题；通过时返回空数组。Schema 无法编译、校验超时或校验异常都视为不通过。 */
export function schemaIssues(schema: unknown, value: unknown): string[] {
  let fn: ValidateFunction;
  try {
    fn = compile(schema);
  } catch (err) {
    return [`Schema 无法编译：${err instanceof Error ? err.message : String(err)}`];
  }
  let ok: boolean;
  regexDeadline = Date.now() + SCHEMA_REGEX_BUDGET_MS;
  try {
    ok = fn(value) as boolean;
  } catch (err) {
    if (err instanceof SchemaRegexTimeout) return ['Schema 正则校验超时（pattern 过于复杂）'];
    if (err instanceof RangeError) return ['Schema 校验失败：存在不消耗输入的循环引用'];
    return [`Schema 校验失败：${err instanceof Error ? err.message : String(err)}`];
  }
  if (ok) return [];
  return (fn.errors ?? [])
    .slice(0, 3)
    .map((e) => `${e.instancePath || '(根)'} ${e.message ?? '不符合要求'}`);
}
