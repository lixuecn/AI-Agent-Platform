import {
  Card,
  Flex,
  Form,
  type FormInstance,
  Input,
  InputNumber,
  Radio,
  Select,
  Switch,
  Typography,
} from 'antd';
import type { ReactNode } from 'react';
import {
  AGENT_CATEGORIES,
  AGENT_CATEGORY_LABELS,
  AGENT_DRAFT_DEFAULTS,
  AGENT_LIMITS,
  ASYNC_TIMEOUT_HARD_MAX_SECONDS,
  type AgentDraftInput,
  type CapabilityView,
  createAgentDraftSchemas,
  DATA_POLICIES,
  DATA_POLICY_LABELS,
  PROTOCOL_ARTIFACT_TYPES,
  PROTOCOL_VERSION,
} from '@agent-studio/contracts';
import { useAgentLimits } from '../../../features/registry/api';
import { ApiError } from '../../../lib/api-client';

/** 表单中 Schema 以 JSON 文本编辑，其余字段与草稿一致。 */
export type DraftFormValues = Omit<AgentDraftInput, 'inputSchema' | 'outputSchema'> & {
  inputSchema?: string;
  outputSchema?: string;
};

export const DRAFT_SECTIONS = [
  {
    key: 'basic',
    title: '基本信息',
    fields: ['name', 'description', 'category', 'tags', 'capabilityIds', 'authorBio'],
  },
  {
    key: 'endpoint',
    title: '协议与地址',
    fields: [
      'protocolVersion',
      'executionMode',
      'executeUrl',
      'healthUrl',
      'statusUrlTemplate',
      'cancelUrlTemplate',
      'streamingAllowed',
    ],
  },
  { key: 'schema', title: 'Schema', fields: ['inputSchema', 'outputSchema'] },
  {
    key: 'price',
    title: '报价与限制',
    fields: [
      'priceMode',
      'priceCredits',
      'maxConcurrency',
      'timeoutSeconds',
      'visibility',
      'idempotencySupported',
    ],
  },
  {
    key: 'data',
    title: '数据声明',
    fields: ['dataPolicy', 'dataPolicyNote', 'allowedArtifactTypes'],
  },
] as const;

export type SectionKey = (typeof DRAFT_SECTIONS)[number]['key'];

export function toFormValues(draft: AgentDraftInput): DraftFormValues {
  const { inputSchema, outputSchema, ...rest } = { ...AGENT_DRAFT_DEFAULTS, ...draft };
  return {
    ...rest,
    inputSchema: JSON.stringify(inputSchema ?? {}, null, 2),
    outputSchema: JSON.stringify(outputSchema ?? {}, null, 2),
  } as DraftFormValues;
}

export class SchemaJsonError extends Error {
  constructor(readonly field: string) {
    super(`${field} 不是合法的 JSON`);
  }
}

/** 空数组即“清空”的字段（完整草稿要求非空）；tags、allowedArtifactTypes 的空数组是合法取值，原样发送。 */
const CLEAR_WHEN_EMPTY_ARRAY = new Set(['capabilityIds']);

const isEmpty = (k: string, v: unknown) =>
  v === undefined ||
  v === null ||
  (typeof v === 'string' && v.trim() === '') ||
  (Array.isArray(v) && v.length === 0 && CLEAR_WHEN_EMPTY_ARRAY.has(k));

/**
 * 表单值 → 草稿。`forUpdate` 时被清空的字段一律发送 null（服务端据此删除该字段），
 * 否则 PATCH 会与旧草稿合并，清空操作被静默忽略。
 */
export function toDraft(values: DraftFormValues, forUpdate: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    if (isEmpty(k, v)) {
      if (forUpdate) out[k] = null;
    } else if (k === 'inputSchema' || k === 'outputSchema') {
      try {
        out[k] = JSON.parse(v as string);
      } catch {
        throw new SchemaJsonError(k);
      }
    } else {
      out[k] = typeof v === 'string' ? v.trim() : v;
    }
  }
  // 免费服务不设积分
  if (values.priceMode === 'free') out.priceCredits = forUpdate ? null : undefined;
  // 同步模式没有状态与取消地址（隐藏字段可能残留切换前的值）
  if (values.executionMode === 'sync') {
    out.statusUrlTemplate = forUpdate ? null : undefined;
    out.cancelUrlTemplate = forUpdate ? null : undefined;
    // 流式片段只适用于异步（20）
    if (out.streamingAllowed) out.streamingAllowed = false;
  }
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

/** 字段路径（如 inputSchema.properties.a.$ref）→ 表单字段与提示。 */
function fieldErrors(details: { path: string; message: string }[]) {
  const map = new Map<string, string[]>();
  for (const d of details) {
    const [top, ...rest] = d.path.replace(/^draft\./, '').split('.');
    if (!top) continue;
    const msg = rest.length ? `${rest.join('.')}：${d.message}` : d.message;
    map.set(top, [...(map.get(top) ?? []), msg]);
  }
  return [...map].map(([name, errors]) => ({ name, errors }));
}

/** 把服务端字段错误或 JSON 解析错误回填到表单，返回出错的字段名（未处理返回空数组）。 */
export function applyDraftErrors(form: FormInstance, err: unknown): string[] {
  if (err instanceof SchemaJsonError) {
    form.setFields([{ name: err.field, errors: ['不是合法的 JSON'] }]);
    return [err.field];
  }
  if (err instanceof ApiError && err.details?.length) {
    const fields = fieldErrors(err.details).filter((f) =>
      DRAFT_SECTIONS.some((s) => (s.fields as readonly string[]).includes(f.name)),
    );
    form.setFields(fields);
    return fields.map((f) => f.name);
  }
  return [];
}

/** 前端预检（宽松：地址规则以服务端配置为准），只检查给定字段。 */
const lenient = createAgentDraftSchemas({
  allowInsecureEndpoints: true,
  // 超时上限以服务端部署配置为准，前端只按硬上限预检
  asyncTimeoutMaxSeconds: ASYNC_TIMEOUT_HARD_MAX_SECONDS,
}).partial;
export function precheck(form: FormInstance, fields: readonly string[]): boolean {
  let draft: Record<string, unknown>;
  try {
    draft = toDraft(form.getFieldsValue(true) as DraftFormValues, false);
  } catch (err) {
    if (err instanceof SchemaJsonError && fields.includes(err.field)) {
      applyDraftErrors(form, err);
      return false;
    }
    return true;
  }
  const r = lenient.safeParse(draft);
  if (r.success) return true;
  const errs = fieldErrors(
    r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
  ).filter((f) => fields.includes(f.name));
  form.setFields(errs);
  return errs.length === 0;
}

export function sectionOf(field: string): SectionKey | undefined {
  return DRAFT_SECTIONS.find((s) => (s.fields as readonly string[]).includes(field))?.key;
}

function Section({
  title,
  children,
  hidden,
}: {
  title: string;
  children: ReactNode;
  hidden?: boolean;
}) {
  return (
    <Card className="soft-card" title={title} style={hidden ? { display: 'none' } : undefined}>
      {children}
    </Card>
  );
}

/**
 * Agent 草稿表单（07 REQ-007）。`visible` 指定显示哪些分组（分步注册时一次显示一组，
 * 其余分组隐藏但保留取值，便于回填服务端错误）。
 */
export function AgentDraftForm({
  form,
  capabilities,
  visible,
  disabled,
  initialValues,
  onValuesChange,
}: {
  form: FormInstance<DraftFormValues>;
  capabilities: CapabilityView[];
  visible?: SectionKey;
  disabled?: boolean;
  initialValues: DraftFormValues;
  /** 用户修改任一字段时调用（用于跟踪未保存状态）。 */
  onValuesChange?: () => void;
}) {
  const mode = Form.useWatch('executionMode', form);
  const priceMode = Form.useWatch('priceMode', form);
  const protocol = Form.useWatch('protocolVersion', form);
  const hide = (key: SectionKey) => visible !== undefined && visible !== key;
  const limits = useAgentLimits();
  const maxTimeout =
    mode === 'sync'
      ? (limits.data?.syncTimeoutMaxSeconds ?? AGENT_LIMITS.syncTimeoutSeconds)
      : (limits.data?.asyncTimeoutMaxSeconds ?? AGENT_LIMITS.asyncTimeoutSeconds);

  return (
    <Form
      form={form}
      layout="vertical"
      requiredMark={false}
      disabled={disabled}
      initialValues={initialValues}
      onValuesChange={onValuesChange}
    >
      <Flex vertical gap={16}>
        <Section title="基本信息" hidden={hide('basic')}>
          <Form.Item
            name="name"
            label="服务名称"
            rules={[{ required: true, message: '名称不能为空' }]}
          >
            <Input maxLength={60} showCount />
          </Form.Item>
          <Form.Item name="description" label="描述">
            <Input.TextArea rows={3} maxLength={2000} showCount />
          </Form.Item>
          <Form.Item name="category" label="分类">
            <Select
              placeholder="选择分类"
              options={AGENT_CATEGORIES.map((c) => ({ value: c, label: AGENT_CATEGORY_LABELS[c] }))}
            />
          </Form.Item>
          <Form.Item name="capabilityIds" label="能力" extra="最多 5 个，调度按能力匹配服务">
            <Select
              mode="multiple"
              placeholder="选择能力"
              maxCount={AGENT_LIMITS.maxCapabilities}
              options={capabilities.map((c) => ({ value: c.id, label: `${c.name}（${c.id}）` }))}
            />
          </Form.Item>
          <Form.Item name="tags" label="标签">
            <Select
              mode="tags"
              placeholder="输入后回车"
              maxCount={AGENT_LIMITS.maxTags}
              open={false}
            />
          </Form.Item>
          <Form.Item name="authorBio" label="作者简介（可选）">
            <Input.TextArea rows={2} maxLength={500} />
          </Form.Item>
        </Section>

        <Section title="协议与地址" hidden={hide('endpoint')}>
          <Form.Item name="protocolVersion" label="协议">
            <Radio.Group
              options={[
                { value: PROTOCOL_VERSION, label: '标准协议 marketplace-http-v1' },
                { value: 'legacy-messages', label: '兼容模式 legacy-messages（仅同步）' },
              ]}
            />
          </Form.Item>
          <Form.Item name="executionMode" label="执行模式">
            <Radio.Group
              options={[
                { value: 'sync', label: '同步（直接返回结果）' },
                {
                  value: 'async',
                  label: '异步（受理后查询状态）',
                  disabled: protocol === 'legacy-messages',
                },
              ]}
            />
          </Form.Item>
          <Form.Item name="executeUrl" label="执行地址" extra="生产环境只允许 https 与默认端口">
            <Input placeholder="https://agent.example.com/agents/image/tasks" />
          </Form.Item>
          <Form.Item name="healthUrl" label="健康检查地址" extra="必须与执行地址同一主机">
            <Input placeholder="https://agent.example.com/health" />
          </Form.Item>
          <Form.Item
            name="statusUrlTemplate"
            label="状态查询地址模板"
            extra="异步模式必填，只能包含 {externalTaskId} 占位符"
            hidden={mode !== 'async'}
          >
            <Input placeholder="https://agent.example.com/agents/image/tasks/{externalTaskId}" />
          </Form.Item>
          <Form.Item
            name="cancelUrlTemplate"
            label="取消地址模板（可选）"
            hidden={mode !== 'async'}
          >
            <Input placeholder="https://agent.example.com/agents/image/tasks/{externalTaskId}/cancel" />
          </Form.Item>
          <Form.Item
            name="streamingAllowed"
            label="允许展示流式片段"
            extra="开启后，通过签名回调推送的 invocation.delta 片段会合并后实时展示给任务发布者（仅供预览，最终结果以完成后的输出为准）"
            valuePropName="checked"
            hidden={mode !== 'async'}
          >
            <Switch />
          </Form.Item>
          <Typography.Text type="secondary">
            认证方式：Bearer Token（凭据在域名验证后配置，见接入文档）
          </Typography.Text>
        </Section>

        <Section title="输入与输出 Schema" hidden={hide('schema')}>
          <Typography.Paragraph type="secondary">
            受限 JSON Schema：根必须是 object；$ref 只能引用本文档；不超过 32 KB、8 层嵌套。
          </Typography.Paragraph>
          <Form.Item name="inputSchema" label="输入 Schema">
            <Input.TextArea rows={8} className="code-input" spellCheck={false} />
          </Form.Item>
          <Form.Item name="outputSchema" label="输出 Schema">
            <Input.TextArea rows={8} className="code-input" spellCheck={false} />
          </Form.Item>
        </Section>

        <Section title="报价与限制" hidden={hide('price')}>
          <Form.Item name="priceMode" label="报价方式">
            <Radio.Group
              options={[
                { value: 'free', label: '免费' },
                { value: 'fixed', label: '固定价格' },
              ]}
            />
          </Form.Item>
          <Form.Item name="priceCredits" label="每次调用积分" hidden={priceMode !== 'fixed'}>
            <InputNumber min={1} precision={0} style={{ width: 200 }} />
          </Form.Item>
          <Form.Item name="maxConcurrency" label={`最大并发（1–${AGENT_LIMITS.maxConcurrency}）`}>
            <InputNumber
              min={1}
              max={AGENT_LIMITS.maxConcurrency}
              precision={0}
              style={{ width: 200 }}
            />
          </Form.Item>
          <Form.Item name="timeoutSeconds" label={`超时秒数（不超过 ${maxTimeout}）`}>
            <InputNumber min={1} max={maxTimeout} precision={0} style={{ width: 200 }} />
          </Form.Item>
          <Form.Item name="visibility" label="可见性">
            <Radio.Group
              options={[
                { value: 'public', label: '公开（市场可见）' },
                { value: 'private', label: '私有（仅自己可用）' },
              ]}
            />
          </Form.Item>
          <Form.Item
            name="idempotencySupported"
            label="支持幂等（同一 Idempotency-Key 不重复执行）"
            valuePropName="checked"
          >
            <Switch />
          </Form.Item>
        </Section>

        <Section title="数据声明" hidden={hide('data')}>
          <Form.Item name="dataPolicy" label="数据使用方式">
            <Radio.Group
              options={DATA_POLICIES.map((p) => ({ value: p, label: DATA_POLICY_LABELS[p] }))}
            />
          </Form.Item>
          <Form.Item name="dataPolicyNote" label="补充说明（可选）">
            <Input.TextArea rows={2} maxLength={500} />
          </Form.Item>
          <Form.Item name="allowedArtifactTypes" label="可能返回的产物类型">
            <Select
              mode="multiple"
              options={PROTOCOL_ARTIFACT_TYPES.map((t) => ({
                value: t,
                label: { image: '图片', file: '文件', text: '文本' }[t],
              }))}
            />
          </Form.Item>
        </Section>
      </Flex>
    </Form>
  );
}
