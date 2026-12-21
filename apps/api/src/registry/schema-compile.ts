import { Ajv2020 } from 'ajv/dist/2020.js';

/**
 * 服务端离线编译检查（07 DES-002）：在 contracts 的受限白名单与引用检查之后，
 * 再用 Ajv（JSON Schema 2020-12）做元 Schema 校验与编译，确保冻结的 Schema 下游一定能编译。
 * 不配置 loadSchema，任何外部引用都无法加载；format 只做白名单检查，不在此校验取值。
 */
const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: false });

export const SCHEMA_FIELDS = ['inputSchema', 'outputSchema'] as const;

/** 返回无法编译的 Schema 字段问题；未提供的字段跳过。 */
export function schemaCompileIssues(
  draft: Record<string, unknown>,
): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  for (const field of SCHEMA_FIELDS) {
    const schema = draft[field];
    if (schema === undefined || schema === null) continue;
    try {
      const fn = ajv.compile(schema as object);
      // 不消耗输入的循环引用（如根上 $ref:"#"）能编译，但任何输入都会让校验栈溢出（09 CR）
      for (const probe of [{}, [], '', 0, null, true]) {
        try {
          fn(probe);
        } catch (e) {
          if (e instanceof RangeError) throw new Error('存在不消耗输入的循环引用', { cause: e });
          throw e;
        }
      }
    } catch (err) {
      issues.push({
        path: field,
        message: `Schema 无法编译：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      ajv.removeSchema(schema as object);
    }
  }
  return issues;
}
