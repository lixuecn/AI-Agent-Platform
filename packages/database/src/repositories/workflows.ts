import { WORKFLOW_TEMPLATES, type WorkflowDefinition } from '@agent-studio/contracts';
import type { Prisma } from '../generated/prisma/client';
import type { Db } from './db';

/** 键序无关的 JSON 序列化（JSONB 会重排键，比较前统一规范化）。 */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v ?? null);
}

/**
 * 内置模板种子（15 REQ-002.02）：按模板 key 幂等。
 * 已有版本的定义未变化时什么都不做；变化时新增一个版本（版本不可修改，进行中的 Run 继续用旧版本）。
 * 并发执行时版本唯一约束保证只生效一份。
 */
export async function seedWorkflowTemplates(db: Db): Promise<void> {
  for (const t of WORKFLOW_TEMPLATES) {
    const def = t.definition;
    await db.workflow.createMany({
      data: [{ key: t.key, name: def.name, description: def.description ?? null, builtin: true }],
      skipDuplicates: true,
    });
    const wf = await db.workflow.findUniqueOrThrow({ where: { key: t.key } });
    if (wf.name !== def.name || wf.description !== (def.description ?? null))
      await db.workflow.update({
        where: { id: wf.id },
        data: { name: def.name, description: def.description ?? null },
      });
    const latest = await db.workflowVersion.findFirst({
      where: { workflowId: wf.id },
      orderBy: { version: 'desc' },
    });
    if (latest && canonical(latest.definition) === canonical(def)) continue;
    await db.workflowVersion.createMany({
      data: [
        {
          workflowId: wf.id,
          version: (latest?.version ?? 0) + 1,
          definition: def as unknown as Prisma.InputJsonValue,
        },
      ],
      skipDuplicates: true,
    });
  }
}

/** 工作流的指定版本或最新版本。 */
export async function versionOf(db: Db, workflowId: string, version?: number) {
  return db.workflowVersion.findFirst({
    where: { workflowId, ...(version ? { version } : {}) },
    orderBy: { version: 'desc' },
    include: { workflow: true },
  });
}

export const definitionOf = (v: { definition: unknown }) =>
  v.definition as unknown as WorkflowDefinition;
