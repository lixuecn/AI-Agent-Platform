import {
  ApiOutlined,
  AppstoreAddOutlined,
  ClockCircleOutlined,
  CloseCircleOutlined,
  FileTextOutlined,
  GiftOutlined,
  HistoryOutlined,
  StopOutlined,
} from '@ant-design/icons';
import { zodResolver } from '@hookform/resolvers/zod';
import {
  Alert,
  App,
  Button,
  Card,
  Col,
  Descriptions,
  Flex,
  Form,
  Input,
  Row,
  Tag,
  Typography,
} from 'antd';
import { type ReactNode, useEffect } from 'react';
import { Controller, type Control, type FieldValues, type Path, useForm } from 'react-hook-form';
import { Link } from 'react-router-dom';
import { z } from 'zod';
import {
  DEVELOPER_STATUS_LABELS,
  developerBioSchema,
  developerDisplayNameSchema,
  developerServiceIntroSchema,
  type DeveloperProfileView,
  emailSchema,
} from '@agent-studio/contracts';
import { ErrorState, Loading } from '../../components/state';
import { applyServerErrors, errorMessage, TextField } from '../../features/auth/form';
import { useSession } from '../../features/auth/session';
import {
  useApplyDeveloper,
  useDeveloperMe,
  useSessionConsistency,
  useUpdateDeveloper,
} from '../../features/developers/api';
import { usePageTitle } from '../../lib/use-page-title';
import { DEVELOPER_LINKS } from '../../navigation';

/** 表单值全部为字符串；空联系邮箱提交时去掉（后端默认账号邮箱）。 */
const optionalEmail = z.union([z.literal(''), emailSchema]);
const applyFormSchema = z.object({
  displayName: developerDisplayNameSchema,
  bio: developerBioSchema,
  contactEmail: optionalEmail,
  serviceIntro: developerServiceIntroSchema,
});
type ApplyValues = z.input<typeof applyFormSchema>;

const profileFormSchema = z.object({
  displayName: developerDisplayNameSchema,
  bio: developerBioSchema,
  contactEmail: emailSchema,
});
type ProfileValues = z.input<typeof profileFormSchema>;

function AreaField<T extends FieldValues>(props: {
  control: Control<T>;
  name: Path<T>;
  label: string;
  maxLength: number;
  placeholder?: string;
}) {
  return (
    <Controller
      control={props.control}
      name={props.name}
      render={({ field, fieldState }) => {
        const id = `field-${props.name}`;
        return (
          <Form.Item
            label={props.label}
            htmlFor={id}
            validateStatus={fieldState.error ? 'error' : undefined}
            help={fieldState.error?.message}
          >
            <Input.TextArea
              {...field}
              value={field.value ?? ''}
              id={id}
              rows={4}
              showCount
              maxLength={props.maxLength}
              placeholder={props.placeholder}
              aria-invalid={!!fieldState.error}
            />
          </Form.Item>
        );
      }}
    />
  );
}

function ApplyForm({
  expectedUserId,
  initial,
}: {
  expectedUserId: string;
  initial?: DeveloperProfileView | null;
}) {
  const { message } = App.useApp();
  const { control, handleSubmit, setError } = useForm<ApplyValues>({
    resolver: zodResolver(applyFormSchema),
    defaultValues: {
      displayName: initial?.displayName ?? '',
      bio: initial?.bio ?? '',
      contactEmail: initial?.contactEmail ?? '',
      serviceIntro: initial?.serviceIntro ?? '',
    },
  });
  const apply = useApplyDeveloper();
  const submit = handleSubmit((v) =>
    apply.mutate(
      {
        ...v,
        expectedUserId,
        // 重新申请带上表单加载时的版本，旧表单不会覆盖其他标签页的新提交
        expectedRevision: initial?.revision,
        contactEmail: v.contactEmail || undefined,
      },
      {
        onSuccess: () => message.success('申请已提交，请等待审核'),
        onError: (err) => applyServerErrors(err, setError) || message.error(errorMessage(err)),
      },
    ),
  );
  return (
    <Form
      layout="vertical"
      requiredMark={false}
      onFinish={submit}
      disabled={apply.isPending}
      style={{ maxWidth: 560 }}
    >
      <TextField control={control} name="displayName" label="开发者显示名" />
      <AreaField control={control} name="bio" label="简介（可选）" maxLength={1000} />
      <TextField
        control={control}
        name="contactEmail"
        label="联系邮箱（可选）"
        type="email"
        placeholder="默认使用账号邮箱"
      />
      <AreaField
        control={control}
        name="serviceIntro"
        label="服务说明"
        maxLength={2000}
        placeholder="你计划接入什么 Agent 服务、提供哪些能力"
      />
      <Button type="primary" htmlType="submit" loading={apply.isPending}>
        提交申请
      </Button>
    </Form>
  );
}

function ProfileForm({ profile }: { profile: DeveloperProfileView }) {
  const { message } = App.useApp();
  const { control, handleSubmit, setError, reset, formState } = useForm<ProfileValues>({
    resolver: zodResolver(profileFormSchema),
    defaultValues: {
      displayName: profile.displayName,
      bio: profile.bio,
      contactEmail: profile.contactEmail,
    },
  });
  const update = useUpdateDeveloper();
  // 渲染时读取 dirtyFields 才会被 react-hook-form 订阅
  const { dirtyFields } = formState;
  // 同一份资料在后台刷新（如其他标签页修改了邮箱）：同步未编辑的字段，保留正在编辑的字段
  useEffect(() => {
    reset(
      { displayName: profile.displayName, bio: profile.bio, contactEmail: profile.contactEmail },
      { keepDirtyValues: true },
    );
  }, [profile.displayName, profile.bio, profile.contactEmail, reset]);
  // 只提交改动过的字段，并带上加载时的资料 ID：账号在其他标签页切换后，后端会拒绝写入（409）
  const submit = handleSubmit((v) => {
    const changed = Object.fromEntries(
      Object.entries(v).filter(([k]) => dirtyFields[k as keyof ProfileValues]),
    );
    if (Object.keys(changed).length === 0) {
      message.info('资料没有变化');
      return;
    }
    update.mutate(
      { profileId: profile.id, ...changed },
      {
        onSuccess: (next) => {
          reset({ displayName: next.displayName, bio: next.bio, contactEmail: next.contactEmail });
          message.success('资料已更新');
        },
        onError: (err) => applyServerErrors(err, setError) || message.error(errorMessage(err)),
      },
    );
  });
  return (
    // 保存期间禁用输入：成功后会以服务端结果重置表单，期间的输入会被覆盖
    <Form
      layout="vertical"
      requiredMark={false}
      onFinish={submit}
      disabled={update.isPending}
      style={{ maxWidth: 560 }}
    >
      <TextField control={control} name="displayName" label="开发者显示名" />
      <AreaField control={control} name="bio" label="简介" maxLength={1000} />
      <TextField control={control} name="contactEmail" label="联系邮箱" type="email" />
      <Button type="primary" htmlType="submit" loading={update.isPending}>
        保存资料
      </Button>
    </Form>
  );
}

const LINK_ICONS: Record<string, ReactNode> = {
  '/developer/agents': <ApiOutlined />,
  '/developer/agents/register': <AppstoreAddOutlined />,
  '/developer/invocations': <HistoryOutlined />,
  '/developer/rewards': <GiftOutlined />,
  '/docs/agent-protocol': <FileTextOutlined />,
};

function DeveloperLinks() {
  return (
    <Row gutter={[16, 16]} role="list" aria-label="开发者入口">
      {DEVELOPER_LINKS.map((l) => {
        const body = (
          <Card className="soft-card" hoverable={l.ready} style={{ height: '100%' }}>
            <Flex vertical gap={8}>
              <Flex justify="space-between" align="center">
                <span className="feature-icon">{LINK_ICONS[l.path]}</span>
                {!l.ready && <Tag>即将上线</Tag>}
              </Flex>
              <Typography.Text strong>{l.label}</Typography.Text>
              <Typography.Text type="secondary">{l.desc}</Typography.Text>
            </Flex>
          </Card>
        );
        return (
          <Col
            key={l.path}
            xs={24}
            sm={12}
            lg={8}
            role="listitem"
            data-testid={`dev-link-${l.label}`}
          >
            {l.ready ? <Link to={l.path}>{body}</Link> : <div aria-disabled>{body}</div>}
          </Col>
        );
      })}
    </Row>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card className="soft-card" title={title} styles={{ body: { padding: 28 } }}>
      {children}
    </Card>
  );
}

/** 开发者中心（06 REQ-004）：按申请状态显示申请表单、审核状态或资料与入口。 */
export function DeveloperCenter() {
  usePageTitle('开发者中心');
  const { user } = useSession();
  const me = useDeveloperMe(user?.id);
  const sameUser = useSessionConsistency(me.data, user);
  if (me.isLoading || !sameUser) return <Loading />;
  // 只有首次加载失败才显示错误页；后台刷新失败保留表单与未保存的输入
  if (!me.data) return <ErrorState error={me.error} onRetry={() => void me.refetch()} />;
  const userId = me.data.userId;
  const { profile } = me.data;
  const status = profile?.status;

  return (
    <Flex vertical gap={24}>
      <div>
        <Typography.Title level={2} style={{ margin: 0 }}>
          开发者中心
        </Typography.Title>
        <Typography.Text type="secondary">
          部署你自己的 Agent 服务，注册到平台后被市场匹配和调用
        </Typography.Text>
      </div>

      {me.error && (
        <Alert
          type="warning"
          showIcon
          message="刷新失败，当前显示的可能不是最新数据"
          action={
            <Button size="small" onClick={() => void me.refetch()}>
              重试
            </Button>
          }
          data-testid="developer-refresh-error"
        />
      )}

      {!profile && (
        <Section title="申请成为 Agent 开发者">
          <Typography.Paragraph type="secondary">
            审核通过后可以注册和管理 Agent 服务。接入前可先阅读
            <Link to="/docs/agent-protocol">接入文档</Link>。
          </Typography.Paragraph>
          <ApplyForm key={userId} expectedUserId={userId} />
        </Section>
      )}

      {status === 'PENDING' && (
        <Alert
          type="info"
          showIcon
          icon={<ClockCircleOutlined />}
          message="申请审核中"
          description={`提交于 ${new Date(profile!.submittedAt).toLocaleString('zh-CN')}，审核结果会显示在这里。`}
          data-testid="developer-status"
        />
      )}

      {status === 'REJECTED' && (
        <>
          <Alert
            type="warning"
            showIcon
            icon={<CloseCircleOutlined />}
            message="申请未通过"
            description={`审核意见：${profile!.reviewNote ?? '无'}。修改后可以重新提交。`}
            data-testid="developer-status"
          />
          <Section title="重新提交申请">
            <ApplyForm
              key={`${userId}:${profile!.revision}`}
              expectedUserId={userId}
              initial={profile}
            />
          </Section>
        </>
      )}

      {status === 'REVOKED' && (
        <Alert
          type="error"
          showIcon
          icon={<StopOutlined />}
          message="开发者身份已被撤销"
          description={`原因：${profile!.reviewNote ?? '无'}。如有疑问请联系管理员。`}
          data-testid="developer-status"
        />
      )}

      {status === 'APPROVED' && (
        <>
          <DeveloperLinks />
          <Row gutter={[24, 24]}>
            <Col xs={24} lg={10}>
              <Section title="开发者资料">
                <Descriptions column={1} size="small" colon={false} data-testid="developer-profile">
                  <Descriptions.Item label="显示名">{profile!.displayName}</Descriptions.Item>
                  <Descriptions.Item label="状态">
                    <Tag color="green">{DEVELOPER_STATUS_LABELS.APPROVED}</Tag>
                  </Descriptions.Item>
                  <Descriptions.Item label="联系邮箱">{profile!.contactEmail}</Descriptions.Item>
                  <Descriptions.Item label="简介">{profile!.bio || '—'}</Descriptions.Item>
                </Descriptions>
              </Section>
            </Col>
            <Col xs={24} lg={14}>
              <Section title="修改资料">
                {/* 按资料 ID 重建表单，换账号后不沿用上一份资料的初始值 */}
                <ProfileForm key={profile!.id} profile={profile!} />
              </Section>
            </Col>
          </Row>
        </>
      )}
    </Flex>
  );
}
