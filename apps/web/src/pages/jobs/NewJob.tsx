import { UploadOutlined } from '@ant-design/icons';
import {
  Alert,
  Button,
  Card,
  Flex,
  Form,
  Input,
  InputNumber,
  Segmented,
  Select,
  Switch,
  Typography,
  Upload,
  type UploadFile,
} from 'antd';
import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import type {
  AttachmentView,
  InputFieldSummary,
  QuoteRequest,
  QuoteView,
} from '@agent-studio/contracts';
import { requestQuote, uploadAttachment } from '../../features/jobs/api';
import { QuoteConfirm } from '../../features/jobs/QuoteConfirm';
import { useMarketAgent } from '../../features/marketplace/api';
import { useCapabilities } from '../../features/registry/api';
import { useWorkflow } from '../../features/workflows/api';
import { ApiError } from '../../lib/api-client';
import { usePageTitle } from '../../lib/use-page-title';

const SIMPLE = new Set(['string', 'number', 'integer', 'boolean']);
const DEFAULT_JSON = '{\n  "prompt": ""\n}';

interface FormValues {
  title: string;
  description: string;
  capabilityId?: string;
  input?: Record<string, unknown>;
  inputJson?: string;
  budgetCredits: number;
}

/** 按 inputSchema 字段渲染输入控件（REQ-014.02）：string / number / boolean / enum。 */
function InputFields({ fields }: { fields: InputFieldSummary[] }) {
  return (
    <>
      {fields.map((f) => {
        const label = f.title ?? f.name;
        const rules = f.required ? [{ required: true, message: `请填写${label}` }] : [];
        const name = ['input', f.name];
        if (f.enum)
          return (
            <Form.Item key={f.name} name={name} label={label} rules={rules} extra={f.description}>
              <Select options={f.enum.map((v) => ({ value: v, label: String(v) }))} />
            </Form.Item>
          );
        if (f.type === 'boolean')
          return (
            <Form.Item
              key={f.name}
              name={name}
              label={label}
              valuePropName="checked"
              extra={f.description}
            >
              <Switch />
            </Form.Item>
          );
        if (f.type === 'number' || f.type === 'integer')
          return (
            <Form.Item key={f.name} name={name} label={label} rules={rules} extra={f.description}>
              <InputNumber
                style={{ width: 200 }}
                precision={f.type === 'integer' ? 0 : undefined}
              />
            </Form.Item>
          );
        return (
          <Form.Item
            key={f.name}
            name={name}
            label={label}
            rules={[
              ...rules,
              ...(f.minLength ? [{ min: f.minLength, message: `至少 ${f.minLength} 个字符` }] : []),
              ...(f.maxLength ? [{ max: f.maxLength, message: `最多 ${f.maxLength} 个字符` }] : []),
            ]}
            extra={f.description}
          >
            <Input.TextArea autoSize={{ minRows: 2, maxRows: 8 }} />
          </Form.Item>
        );
      })}
    </>
  );
}

function errorText(e: unknown): { message: string; details: string[] } {
  if (e instanceof ApiError)
    return { message: e.message, details: (e.details ?? []).map((d) => d.message) };
  return { message: '请求失败，请稍后重试', details: [] };
}

type Mode = 'agent' | 'auto' | 'template';

/** 发布任务（13 REQ-014.02；15 模板任务）：填写需求与输入 → 报价 → 确认外发 → 提交。 */
export function NewJob() {
  usePageTitle('发布任务');
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const agentId = params.get('agentId');
  const workflowId = params.get('workflowId');
  const [mode, setMode] = useState<Mode>(workflowId ? 'template' : agentId ? 'agent' : 'auto');
  const agent = useMarketAgent(agentId ?? '', !!agentId);
  const workflow = useWorkflow(workflowId);
  const template = mode === 'template' ? workflow.data : undefined;
  const caps = useCapabilities();
  const [form] = Form.useForm<FormValues>();
  // 受控文件列表是附件的唯一来源（CR）：已移除项的迟到上传结果被 antd 忽略，
  // 返回修改需求时列表与实际提交的附件一致
  const [fileList, setFileList] = useState<UploadFile<AttachmentView>[]>([]);
  const attachments = fileList.flatMap((f) =>
    f.status === 'done' && f.response ? [f.response] : [],
  );
  const uploading = fileList.some((f) => f.status === 'uploading');
  const [quote, setQuote] = useState<QuoteView | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const detail = mode === 'agent' && agentId ? agent.query.data : undefined;
  const fields = detail?.inputFields ?? [];
  const structured = !!detail && fields.length > 0 && fields.every((f) => SIMPLE.has(f.type));

  const onQuote = async (v: FormValues) => {
    setError(null);
    let input: Record<string, unknown>;
    if (structured) {
      input = Object.fromEntries(
        Object.entries(v.input ?? {}).filter(([, x]) => x !== undefined && x !== null && x !== ''),
      );
    } else {
      try {
        const parsed: unknown = JSON.parse(v.inputJson ?? '{}');
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
          throw new Error('not object');
        input = parsed as Record<string, unknown>;
      } catch {
        form.setFields([{ name: 'inputJson', errors: ['请输入 JSON 对象'] }]);
        return;
      }
    }
    const body: QuoteRequest = {
      title: v.title,
      description: v.description,
      mode,
      ...(mode === 'agent'
        ? { agentId: agentId! }
        : mode === 'template'
          ? { workflowId: workflowId! }
          : { requiredCapabilities: [v.capabilityId!] }),
      input,
      attachmentIds: attachments.map((a) => a.id),
      budgetCredits: v.budgetCredits,
    };
    setQuoting(true);
    try {
      setQuote(await requestQuote(body));
    } catch (e) {
      setError(e);
    } finally {
      setQuoting(false);
    }
  };

  if (quote)
    return (
      <Flex vertical gap={16} style={{ maxWidth: 820 }}>
        <Typography.Title level={3} style={{ margin: 0 }}>
          发布任务
        </Typography.Title>
        <QuoteConfirm
          quote={quote}
          onAccepted={(jobId) => navigate(`/jobs/${jobId}`)}
          onRequote={() => setQuote(null)}
        />
      </Flex>
    );

  const err = error ? errorText(error) : null;
  return (
    <Flex vertical gap={16} style={{ maxWidth: 820 }}>
      <Typography.Title level={3} style={{ margin: 0 }}>
        发布任务
      </Typography.Title>
      <Card className="glass">
        <Form<FormValues>
          form={form}
          layout="vertical"
          initialValues={{ budgetCredits: 200, inputJson: DEFAULT_JSON }}
          onFinish={(v) => void onQuote(v)}
        >
          <Form.Item label="执行方式">
            <Segmented
              value={mode}
              onChange={(v) => setMode(v as Mode)}
              options={[
                { value: 'agent', label: '指定服务', disabled: !agentId },
                { value: 'auto', label: '自动匹配' },
                { value: 'template', label: '工作流模板', disabled: !workflowId },
              ]}
            />
          </Form.Item>
          {mode === 'agent' && agentId && (
            <Form.Item label="服务">
              {agent.query.isLoading ? (
                <Typography.Text type="secondary">加载中…</Typography.Text>
              ) : detail ? (
                <Typography.Text strong>
                  {detail.name}（
                  {detail.price.mode === 'free' ? '免费' : `${detail.price.credits} 积分`}）
                </Typography.Text>
              ) : (
                <Typography.Text type="danger">
                  服务不存在或不可用，<Link to="/agents">返回市场</Link>
                </Typography.Text>
              )}
            </Form.Item>
          )}
          {mode === 'template' && (
            <Form.Item
              label="工作流模板"
              extra="每个节点由匹配选出的服务执行，报价为各节点服务费之和加平台费"
            >
              {workflow.isLoading ? (
                <Typography.Text type="secondary">加载中…</Typography.Text>
              ) : template ? (
                <Flex vertical gap={4}>
                  <Typography.Text strong data-testid="template-name">
                    {template.name}（v{template.version}）
                  </Typography.Text>
                  <Typography.Text type="secondary">
                    {template.nodes.map((n) => n.label).join(' → ')}
                  </Typography.Text>
                </Flex>
              ) : (
                <Typography.Text type="danger">
                  模板不存在，<Link to="/workflows">返回工作流</Link>
                </Typography.Text>
              )}
            </Form.Item>
          )}
          {mode === 'auto' && (
            <Form.Item
              name="capabilityId"
              label="所需能力"
              rules={[{ required: true, message: '请选择所需能力' }]}
            >
              <Select
                showSearch
                optionFilterProp="label"
                loading={caps.isLoading}
                options={(caps.data ?? []).map((c) => ({ value: c.id, label: c.name }))}
              />
            </Form.Item>
          )}
          <Form.Item
            name="title"
            label="标题"
            rules={[{ required: true, message: '请填写标题' }, { max: 100 }]}
          >
            <Input />
          </Form.Item>
          <Form.Item
            name="description"
            label="需求描述"
            rules={[{ required: true, message: '请填写需求描述' }, { max: 10000 }]}
          >
            <Input.TextArea autoSize={{ minRows: 3, maxRows: 10 }} />
          </Form.Item>
          {structured ? (
            <InputFields fields={fields} />
          ) : (
            <Form.Item
              name="inputJson"
              label="输入（JSON）"
              extra="按服务的输入格式填写；复杂结构使用 JSON 编辑"
              rules={[{ required: true, message: '请填写输入' }]}
            >
              <Input.TextArea
                autoSize={{ minRows: 4, maxRows: 16 }}
                style={{ fontFamily: 'monospace' }}
              />
            </Form.Item>
          )}
          <Form.Item
            label="附件"
            extra="txt、md、csv、json、pdf、png、jpg、webp，单个不超过 10 MB，最多 5 个"
          >
            <Upload
              maxCount={5}
              fileList={fileList}
              onChange={({ fileList: next }) => setFileList(next)}
              customRequest={({ file, onSuccess, onError }) => {
                uploadAttachment(file as File).then(
                  (a) => onSuccess?.(a),
                  (e: unknown) => onError?.(e as Error),
                );
              }}
            >
              <Button icon={<UploadOutlined />}>上传附件</Button>
            </Upload>
          </Form.Item>
          <Form.Item
            name="budgetCredits"
            label="预算（积分）"
            rules={[{ required: true, message: '请填写预算' }]}
          >
            <InputNumber min={0} precision={0} style={{ width: 200 }} />
          </Form.Item>
          {err && (
            <Alert
              type="error"
              showIcon
              style={{ marginBottom: 16 }}
              message={err.message}
              description={err.details.length > 0 ? err.details.join('；') : undefined}
            />
          )}
          <Button
            type="primary"
            htmlType="submit"
            loading={quoting}
            disabled={
              (mode === 'agent' && !detail) || (mode === 'template' && !template) || uploading
            }
          >
            获取报价
          </Button>
        </Form>
      </Card>
    </Flex>
  );
}
