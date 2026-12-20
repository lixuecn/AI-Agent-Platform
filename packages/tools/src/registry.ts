import { z } from 'zod';
import { type AnyToolDefinition, toolMetaSchema } from './types';

/** 由 Zod 生成 JSON Schema（供模型工具调用与前端展示）。 */
export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, { io: 'input' }) as Record<
    string,
    unknown
  >;
  return rest;
}

/** 工具注册中心（04 DES-001）：按 ID 解析；重复 ID 直接抛错，使启动失败。 */
export class ToolRegistry {
  private readonly tools = new Map<string, AnyToolDefinition>();

  register(def: AnyToolDefinition): this {
    const meta = toolMetaSchema.safeParse(def);
    if (!meta.success) {
      throw new Error(
        `工具定义不合法（${def.id}）：${meta.error.issues.map((i) => i.message).join('；')}`,
      );
    }
    if (this.tools.has(def.id)) throw new Error(`工具 ID 重复：${def.id}`);
    this.tools.set(def.id, def);
    return this;
  }

  get(id: string): AnyToolDefinition | undefined {
    return this.tools.get(id);
  }

  list(): AnyToolDefinition[] {
    return [...this.tools.values()];
  }
}
