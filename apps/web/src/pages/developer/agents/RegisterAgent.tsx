import { App, Button, Flex, Form, Steps, Typography } from 'antd';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AGENT_DRAFT_DEFAULTS } from '@agent-studio/contracts';
import { ErrorState, Loading } from '../../../components/state';
import { errorMessage } from '../../../features/auth/form';
import { useCapabilities, useCreateAgent } from '../../../features/registry/api';
import { usePageTitle } from '../../../lib/use-page-title';
import {
  AgentDraftForm,
  applyDraftErrors,
  DRAFT_SECTIONS,
  type DraftFormValues,
  precheck,
  sectionOf,
  toDraft,
  toFormValues,
} from './AgentDraftForm';

const INITIAL = toFormValues(AGENT_DRAFT_DEFAULTS);

/** 注册服务（07 REQ-007）：分步填写，最后保存为草稿。 */
export function RegisterAgent() {
  usePageTitle('注册服务');
  const { message } = App.useApp();
  const navigate = useNavigate();
  const caps = useCapabilities();
  const create = useCreateAgent();
  const [form] = Form.useForm<DraftFormValues>();
  const [step, setStep] = useState(0);
  const section = DRAFT_SECTIONS[step]!;
  const last = step === DRAFT_SECTIONS.length - 1;

  if (caps.isLoading) return <Loading />;
  if (caps.error) return <ErrorState error={caps.error} />;

  const next = async () => {
    try {
      await form.validateFields(section.fields as unknown as string[]);
    } catch {
      return;
    }
    if (precheck(form, section.fields)) setStep((s) => s + 1);
  };

  const save = async () => {
    try {
      await form.validateFields(['name']);
    } catch {
      setStep(0);
      return;
    }
    let draft: Record<string, unknown>;
    try {
      draft = toDraft(form.getFieldsValue(true), false);
    } catch (err) {
      const [field] = applyDraftErrors(form, err);
      if (field) setStep(DRAFT_SECTIONS.findIndex((s) => s.key === sectionOf(field)));
      return;
    }
    create.mutate(draft, {
      onSuccess: (agent) => {
        message.success('草稿已保存');
        navigate(`/developer/agents/${agent.id}/settings`);
      },
      onError: (err) => {
        const fields = applyDraftErrors(form, err);
        if (fields.length) {
          // 跳到第一个出错字段所在的步骤
          const idx = DRAFT_SECTIONS.findIndex((s) => s.key === sectionOf(fields[0]!));
          if (idx >= 0) setStep(idx);
          message.error('部分字段不合法，请检查');
        } else message.error(errorMessage(err));
      },
    });
  };

  return (
    <Flex vertical gap={24}>
      <div>
        <Typography.Title level={2} style={{ margin: 0 }}>
          注册服务
        </Typography.Title>
        <Typography.Text type="secondary">
          保存为草稿后，完成域名验证、凭据配置与接口测试即可提交审核
        </Typography.Text>
      </div>
      <Steps
        current={step}
        onChange={(i) => i < step && setStep(i)}
        items={DRAFT_SECTIONS.map((s) => ({ title: s.title }))}
      />
      <AgentDraftForm
        form={form}
        capabilities={caps.data ?? []}
        visible={section.key}
        initialValues={INITIAL}
      />
      <Flex gap={12}>
        {step > 0 && <Button onClick={() => setStep((s) => s - 1)}>上一步</Button>}
        {!last && (
          <Button type="primary" onClick={() => void next()}>
            下一步
          </Button>
        )}
        {last && (
          <Button type="primary" loading={create.isPending} onClick={() => void save()}>
            保存草稿
          </Button>
        )}
      </Flex>
    </Flex>
  );
}
