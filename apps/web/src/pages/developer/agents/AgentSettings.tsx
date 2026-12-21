import { CheckCircleFilled, CloseCircleFilled } from '@ant-design/icons';
import {
  Alert,
  App,
  Button,
  Card,
  Flex,
  Form,
  List,
  Popconfirm,
  Table,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { AgentDetailView, AgentVersionView } from '@agent-studio/contracts';
import { ErrorState, Loading } from '../../../components/state';
import { errorMessage } from '../../../features/auth/form';
import {
  useAgent,
  useCapabilities,
  usePauseAgent,
  useResumeAgent,
  useSubmitAgent,
  useUpdateAgent,
} from '../../../features/registry/api';
import { AgentStatusTag, DraftStatusTag, HealthTag } from '../../../features/registry/labels';
import { ApiError } from '../../../lib/api-client';
import { usePageTitle } from '../../../lib/use-page-title';
import { AccessPanel } from './AccessPanel';
import { TestPanel } from './TestPanel';
import {
  AgentDraftForm,
  applyDraftErrors,
  type DraftFormValues,
  toDraft,
  toFormValues,
} from './AgentDraftForm';

const EDITABLE = ['CLEAN', 'EDITING', 'REJECTED'];

function DraftEditor({
  agent,
  dirty,
  onDirtyChange,
}: {
  agent: AgentDetailView;
  dirty: boolean;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { message } = App.useApp();
  const caps = useCapabilities();
  const update = useUpdateAgent(agent.id);
  const [form] = Form.useForm<DraftFormValues>();
  // 表单当前内容所基于的草稿版本：保存时以它做条件更新，避免旧内容覆盖其他页面的新保存
  const [baseRevision, setBaseRevision] = useState(agent.draftRevision);
  const editable = EDITABLE.includes(agent.draftStatus) && agent.status !== 'DISABLED';
  const stale = agent.draftRevision !== baseRevision;

  const reload = useCallback(() => {
    form.resetFields();
    form.setFieldsValue(toFormValues(agent.draft));
    setBaseRevision(agent.draftRevision);
    onDirtyChange(false);
  }, [agent.draft, agent.draftRevision, form, onDirtyChange]);

  // 服务端草稿变化（本页保存成功或其他页面保存）：没有未保存修改时直接载入；有则保留本地内容并提示
  useEffect(() => {
    if (stale && !dirty) reload();
  }, [stale, dirty, reload]);

  const save = async () => {
    try {
      await form.validateFields(['name']);
    } catch {
      return;
    }
    let draft: Record<string, unknown>;
    try {
      draft = toDraft(form.getFieldsValue(true), true);
    } catch (err) {
      applyDraftErrors(form, err);
      return;
    }
    update.mutate(
      { draftRevision: baseRevision, draft },
      {
        onSuccess: () => {
          message.success('草稿已保存');
          onDirtyChange(false);
        },
        onError: (err) => {
          if (applyDraftErrors(form, err).length) message.error('部分字段不合法，请检查');
          else message.error(errorMessage(err));
        },
      },
    );
  };

  return (
    <Flex vertical gap={16}>
      {!editable && (
        <Alert
          type="info"
          showIcon
          message={
            agent.status === 'DISABLED' ? '服务已被禁用，不能修改' : '草稿审核中，暂不能修改'
          }
        />
      )}
      {stale && dirty && (
        <Alert
          type="warning"
          showIcon
          data-testid="draft-stale"
          message="草稿已在其他页面更新，当前修改基于旧版本，保存会失败"
          action={
            <Button size="small" onClick={reload}>
              放弃本地修改并载入最新草稿
            </Button>
          }
        />
      )}
      {agent.currentVersion !== null && editable && (
        <Alert
          type="info"
          showIcon
          message={`修改会保存为新版本草稿，审核通过前线上仍使用 v${agent.currentVersion}`}
        />
      )}
      <AgentDraftForm
        form={form}
        capabilities={caps.data ?? []}
        initialValues={toFormValues(agent.draft)}
        disabled={!editable || update.isPending}
        onValuesChange={() => onDirtyChange(true)}
      />
      {editable && (
        <Flex gap={12} align="center">
          <Button type="primary" loading={update.isPending} onClick={() => void save()}>
            保存草稿
          </Button>
          {dirty && <Typography.Text type="warning">有未保存的修改</Typography.Text>}
        </Flex>
      )}
    </Flex>
  );
}

function PublishPanel({
  agent,
  refetch,
  unsaved,
}: {
  agent: AgentDetailView;
  refetch: () => void;
  /** 配置页有未保存的修改：提交会发送服务端的旧草稿，因此禁止提交。 */
  unsaved: boolean;
}) {
  const { message } = App.useApp();
  const submit = useSubmitAgent(agent.id);
  const pause = usePauseAgent(agent.id);
  const resume = useResumeAgent(agent.id);
  const submittable =
    ['EDITING', 'REJECTED'].includes(agent.draftStatus) && agent.status !== 'DISABLED';
  const onError = (err: unknown) => {
    message.error(errorMessage(err));
    // 前置条件未满足或状态已变化：重新读取最新的清单与状态
    if (err instanceof ApiError && [409, 422].includes(err.status)) refetch();
  };

  return (
    <Flex vertical gap={16}>
      <Card className="soft-card" title="提交审核">
        {agent.draftStatus === 'IN_REVIEW' && (
          <Alert type="info" showIcon message="已提交，等待审核" />
        )}
        {agent.draftStatus === 'CLEAN' && (
          <Typography.Text type="secondary">没有待发布的修改。</Typography.Text>
        )}
        {submittable && (
          <Flex vertical gap={12}>
            {agent.publishBlockers.length === 0 ? (
              <Alert type="success" showIcon message="前置条件已满足，可以提交审核" />
            ) : (
              <List
                size="small"
                header={<Typography.Text strong>提交前还需完成</Typography.Text>}
                dataSource={agent.publishBlockers}
                data-testid="publish-blockers"
                renderItem={(b) => (
                  <List.Item>
                    <Flex vertical gap={4}>
                      <span>
                        <CloseCircleFilled style={{ color: '#ef4444', marginRight: 8 }} />
                        {b.message}
                      </span>
                      {b.fields?.map((f) => (
                        <Typography.Text key={f.path} type="secondary" style={{ paddingLeft: 22 }}>
                          {f.path}：{f.message}
                        </Typography.Text>
                      ))}
                    </Flex>
                  </List.Item>
                )}
              />
            )}
            {unsaved && (
              <Alert
                type="warning"
                showIcon
                data-testid="unsaved-warning"
                message="配置页有未保存的修改，请先保存草稿再提交审核"
              />
            )}
            <div>
              <Button
                type="primary"
                disabled={unsaved}
                loading={submit.isPending}
                onClick={() =>
                  submit.mutate(agent.draftRevision, {
                    onSuccess: () => message.success('已提交审核'),
                    onError,
                  })
                }
              >
                提交审核
              </Button>
            </div>
          </Flex>
        )}
      </Card>
      <Card className="soft-card" title="运行状态">
        <Flex gap={12} align="center">
          {agent.status === 'PUBLISHED' && (
            <Popconfirm
              title="暂停后不再分配新任务，进行中的调用会继续完成"
              onConfirm={() => pause.mutate(undefined, { onError })}
            >
              <Button loading={pause.isPending}>暂停服务</Button>
            </Popconfirm>
          )}
          {agent.status === 'PAUSED' && (
            <Button
              loading={resume.isPending}
              onClick={() => resume.mutate(undefined, { onError })}
            >
              恢复服务
            </Button>
          )}
          {!['PUBLISHED', 'PAUSED'].includes(agent.status) && (
            <Typography.Text type="secondary">发布后可以暂停或恢复服务。</Typography.Text>
          )}
        </Flex>
      </Card>
    </Flex>
  );
}

function Versions({ versions }: { versions: AgentVersionView[] }) {
  return (
    <Card className="soft-card">
      <Table<AgentVersionView>
        rowKey="id"
        dataSource={versions}
        pagination={false}
        locale={{ emptyText: '尚未发布任何版本' }}
        columns={[
          { title: '版本', dataIndex: 'version', render: (v: number) => `v${v}` },
          {
            title: '状态',
            dataIndex: 'status',
            render: (s: string) =>
              s === 'ACTIVE' ? <Tag color="green">当前版本</Tag> : <Tag>已被替换</Tag>,
          },
          { title: '协议', dataIndex: 'protocolVersion' },
          {
            title: '模式',
            dataIndex: 'executionMode',
            render: (m: string) => (m === 'sync' ? '同步' : '异步'),
          },
          {
            title: '执行地址',
            render: (_, v) => <Typography.Text code>{v.snapshot.executeUrl}</Typography.Text>,
          },
          {
            title: '发布时间',
            dataIndex: 'publishedAt',
            render: (t: string) => new Date(t).toLocaleString('zh-CN'),
          },
        ]}
      />
    </Card>
  );
}

/** 服务配置（07 REQ-007、08 REQ-005）：编辑草稿、归属验证与凭据、查看版本、提交审核、暂停与恢复。 */
export function AgentSettings() {
  const { id = '' } = useParams();
  const agent = useAgent(id);
  const [dirty, setDirty] = useState(false);
  useEffect(() => setDirty(false), [id]);
  usePageTitle(agent.data ? `${agent.data.name} - 服务配置` : '服务配置');
  if (agent.isLoading) return <Loading />;
  if (!agent.data) return <ErrorState error={agent.error} onRetry={() => void agent.refetch()} />;
  const a = agent.data;
  return (
    <Flex vertical gap={24}>
      <Flex vertical gap={8}>
        <Typography.Title level={2} style={{ margin: 0 }} data-testid="agent-name">
          {a.name}
        </Typography.Title>
        <Flex gap={4} wrap align="center">
          <AgentStatusTag status={a.status} />
          <DraftStatusTag status={a.currentVersion === null ? 'CLEAN' : a.draftStatus} />
          <HealthTag health={a.health} />
          <Typography.Text type="secondary">
            {a.currentVersion === null ? '尚未发布' : `当前版本 v${a.currentVersion}`}
          </Typography.Text>
          <Link to={`/developer/agents/${a.id}/monitor`}>服务监控</Link>
        </Flex>
      </Flex>
      {a.draftStatus === 'REJECTED' && a.reviewNote && (
        <Alert
          type="warning"
          showIcon
          message="审核未通过"
          description={`审核意见：${a.reviewNote}`}
        />
      )}
      {a.status === 'DISABLED' && (
        <Alert
          type="error"
          showIcon
          message="服务已被管理员禁用"
          description={`原因：${a.disabledReason ?? '无'}。如有疑问请联系管理员。`}
        />
      )}
      <Tabs
        items={[
          {
            key: 'draft',
            label: '配置',
            children: <DraftEditor key={a.id} agent={a} dirty={dirty} onDirtyChange={setDirty} />,
          },
          {
            key: 'access',
            label: '接入',
            children: <AccessPanel agent={a} />,
          },
          {
            key: 'test',
            label: '测试',
            children: <TestPanel agent={a} />,
          },
          {
            key: 'publish',
            label: (
              <span>
                发布
                {a.publishBlockers.length === 0 &&
                  ['EDITING', 'REJECTED'].includes(a.draftStatus) && (
                    <CheckCircleFilled style={{ color: '#22c55e', marginLeft: 6 }} />
                  )}
              </span>
            ),
            children: (
              <PublishPanel agent={a} refetch={() => void agent.refetch()} unsaved={dirty} />
            ),
          },
          {
            key: 'versions',
            label: `版本（${a.versions.length}）`,
            children: <Versions versions={a.versions} />,
          },
        ]}
      />
    </Flex>
  );
}
