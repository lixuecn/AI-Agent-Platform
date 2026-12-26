/**
 * 单次匹配内的输入兼容校验（12 CR）：同一 Schema 内容只校验一次；累计耗时达到预算后不再校验，
 * 返回 null 表示“未检查”（调用方停止扫描并把结果标记为不完整）。每次校验自身另有正则超时（09）。
 */
export function createInputChecker(
  input: unknown,
  validate: (schema: unknown, value: unknown) => string[],
  budgetMs: number,
  now: () => number = () => performance.now(),
) {
  const verdicts = new Map<string, boolean>();
  let spent = 0;
  let exhausted = false;
  return {
    check(schema: unknown): boolean | null {
      const key = JSON.stringify(schema) ?? 'undefined';
      const cached = verdicts.get(key);
      if (cached !== undefined) return cached;
      if (spent >= budgetMs) {
        exhausted = true;
        return null;
      }
      const t0 = now();
      const ok = validate(schema, input).length === 0;
      spent += now() - t0;
      // 本次校验后达到预算即标记耗尽：调用方据此立即停止扫描（CR2：不再依赖下一次未命中缓存的校验）
      if (spent >= budgetMs) exhausted = true;
      verdicts.set(key, ok);
      return ok;
    },
    get exhausted() {
      return exhausted;
    },
  };
}
