import {
  HistoryOutlined,
  RightOutlined,
  RobotOutlined,
  UnorderedListOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import {
  App,
  Button,
  Card,
  Col,
  Descriptions,
  Divider,
  Flex,
  Form,
  Row,
  Space,
  Tabs,
  Tag,
  Typography,
  Upload,
} from 'antd';
import { useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { Link } from 'react-router-dom';
import { z } from 'zod';
import {
  AVATAR_MAX_BYTES,
  AVATAR_MIME_TYPES,
  changePasswordSchema,
  passwordSchema,
  ROLE_LABELS,
  updateProfileSchema,
  type UpdateProfileInput,
  type UserSummary,
} from '@agent-studio/contracts';
import { api } from '../lib/api-client';
import { usePageTitle } from '../lib/use-page-title';
import { applyServerErrors, errorMessage, TextField } from '../features/auth/form';
import { useSession, useSetSession } from '../features/auth/session';
import { UserAvatar } from '../features/auth/UserAvatar';
import { useCreditAccount } from '../features/credits/api';
import { formatCredits } from '../features/credits/labels';

const ROLE_COLORS: Record<UserSummary['roles'][number], string> = {
  USER: 'blue',
  DEVELOPER: 'purple',
  REVIEWER: 'cyan',
  OPERATOR: 'orange',
  ADMIN: 'magenta',
};

const passwordFormSchema = z
  .object({
    currentPassword: changePasswordSchema.shape.currentPassword,
    newPassword: passwordSchema,
    confirm: z.string(),
  })
  .refine((v) => v.newPassword === v.confirm, {
    path: ['confirm'],
    message: '两次输入的密码不一致',
  });
type PasswordValues = z.infer<typeof passwordFormSchema>;

function ProfileForm({ user }: { user: UserSummary }) {
  const { message } = App.useApp();
  const setSession = useSetSession();
  const { control, handleSubmit, setError, reset } = useForm<UpdateProfileInput>({
    resolver: zodResolver(updateProfileSchema),
    defaultValues: { nickname: user.nickname },
  });
  useEffect(() => reset({ nickname: user.nickname }), [user.nickname, reset]);
  const mutation = useMutation({
    mutationFn: (v: UpdateProfileInput) => api.patch<UserSummary>('/users/me', v),
    onSuccess: (me) => {
      setSession(me);
      message.success('昵称已更新');
    },
    onError: (err) => applyServerErrors(err, setError) || message.error(errorMessage(err)),
  });
  return (
    <Form
      layout="vertical"
      requiredMark={false}
      onFinish={handleSubmit((v) => mutation.mutate(v))}
      style={{ maxWidth: 420 }}
    >
      <TextField control={control} name="nickname" label="昵称" autoComplete="nickname" />
      <Button type="primary" htmlType="submit" loading={mutation.isPending}>
        保存昵称
      </Button>
    </Form>
  );
}

function AvatarUpload() {
  const { message } = App.useApp();
  const setSession = useSetSession();
  const mutation = useMutation({
    mutationFn: (file: File) => {
      const form = new FormData();
      form.append('file', file);
      return api.post<UserSummary>('/users/me/avatar', form);
    },
    onSuccess: (me) => {
      setSession(me);
      message.success('头像已更新');
    },
    onError: (err) => message.error(errorMessage(err)),
  });
  return (
    <Upload
      accept={AVATAR_MIME_TYPES.join(',')}
      showUploadList={false}
      beforeUpload={(file) => {
        // 前端预检只为提示，最终以后端按文件头校验为准
        if (!(AVATAR_MIME_TYPES as readonly string[]).includes(file.type)) {
          message.error('仅支持 PNG、JPEG、WebP 格式的图片');
          return Upload.LIST_IGNORE;
        }
        if (file.size > AVATAR_MAX_BYTES) {
          message.error('头像不能超过 2 MB');
          return Upload.LIST_IGNORE;
        }
        mutation.mutate(file);
        return false;
      }}
    >
      <Button icon={<UploadOutlined />} loading={mutation.isPending}>
        更换头像
      </Button>
    </Upload>
  );
}

function PasswordForm() {
  const { message } = App.useApp();
  const { control, handleSubmit, setError, reset } = useForm<PasswordValues>({
    resolver: zodResolver(passwordFormSchema),
    defaultValues: { currentPassword: '', newPassword: '', confirm: '' },
  });
  const mutation = useMutation({
    mutationFn: (v: PasswordValues) =>
      api.put('/users/me/password', {
        currentPassword: v.currentPassword,
        newPassword: v.newPassword,
      }),
    onSuccess: () => {
      reset();
      message.success('密码已修改，其他设备上的登录已退出');
    },
    onError: (err) => {
      if (err instanceof Error && 'code' in err && err.code === 'INVALID_CURRENT_PASSWORD') {
        setError('currentPassword', { message: '当前密码不正确' });
      } else if (!applyServerErrors(err, setError)) {
        message.error(errorMessage(err));
      }
    },
  });
  return (
    <Form
      layout="vertical"
      requiredMark={false}
      onFinish={handleSubmit((v) => mutation.mutate(v))}
      style={{ maxWidth: 420 }}
    >
      <TextField
        control={control}
        name="currentPassword"
        label="当前密码"
        type="password"
        autoComplete="current-password"
      />
      <TextField
        control={control}
        name="newPassword"
        label="新密码"
        type="password"
        autoComplete="new-password"
      />
      <TextField
        control={control}
        name="confirm"
        label="确认新密码"
        type="password"
        autoComplete="new-password"
      />
      <Button htmlType="submit" loading={mutation.isPending}>
        修改密码
      </Button>
    </Form>
  );
}

/** 个人设置入口（06 REQ-006）：开发者显示开发者中心，其他用户显示申请入口。 */
function shortcutsFor(user: UserSummary) {
  const isDeveloper = user.roles.includes('DEVELOPER');
  return [
    { to: '/jobs', label: '我的任务', icon: <UnorderedListOutlined /> },
    { to: '/account/credits', label: '积分流水', icon: <HistoryOutlined /> },
    {
      to: '/developer',
      label: isDeveloper ? '开发者中心' : '申请成为开发者',
      icon: <RobotOutlined />,
    },
  ];
}

/** 个人设置页（02 REQ-004.04；可用积分 03 REQ-007.01）。 */
export function Profile() {
  usePageTitle('个人设置');
  const { user } = useSession();
  const credits = useCreditAccount();
  if (!user) return null;
  return (
    <Flex vertical gap={24}>
      <div>
        <Typography.Title level={2} style={{ margin: 0 }}>
          个人设置
        </Typography.Title>
        <Typography.Text type="secondary">管理你的个人资料与账户安全</Typography.Text>
      </div>
      <Row gutter={[24, 24]} align="top">
        <Col xs={24} lg={8}>
          <Card className="soft-card" styles={{ body: { padding: 28 } }}>
            <Flex vertical align="center" gap={12} style={{ textAlign: 'center' }}>
              <UserAvatar user={user} size={96} />
              <div>
                <Typography.Title level={4} style={{ margin: '4px 0 2px' }}>
                  {user.nickname}
                </Typography.Title>
                <Typography.Text type="secondary">{user.email}</Typography.Text>
              </div>
              <Space size={6} wrap style={{ justifyContent: 'center' }}>
                {user.roles.map((r) => (
                  <Tag key={r} color={ROLE_COLORS[r]} variant="filled">
                    {ROLE_LABELS[r]}
                  </Tag>
                ))}
              </Space>
              <AvatarUpload />
            </Flex>
            <Link to="/account/credits" className="profile-credits" data-testid="profile-credits">
              <Typography.Text type="secondary">可用积分</Typography.Text>
              <span className="gradient-text">
                {credits.data ? formatCredits(credits.data.available) : '—'}
              </span>
            </Link>
            <Divider style={{ margin: '24px 0 12px' }} />
            <Flex vertical>
              {shortcutsFor(user).map((s) => (
                <Link key={s.to} to={s.to} className="profile-shortcut">
                  <Space>
                    {s.icon}
                    {s.label}
                  </Space>
                  <RightOutlined style={{ fontSize: 12, color: '#94a3b8' }} />
                </Link>
              ))}
            </Flex>
          </Card>
        </Col>
        <Col xs={24} lg={16}>
          <Card className="soft-card" styles={{ body: { padding: '8px 28px 28px' } }}>
            <Tabs
              items={[
                {
                  key: 'profile',
                  label: '基本资料',
                  children: (
                    <Flex vertical gap={20}>
                      <Descriptions
                        column={1}
                        size="small"
                        colon={false}
                        styles={{ label: { width: 72, color: '#64748b' } }}
                      >
                        <Descriptions.Item label="邮箱">{user.email}</Descriptions.Item>
                        <Descriptions.Item label="注册时间">
                          {new Date(user.createdAt).toLocaleDateString('zh-CN')}
                        </Descriptions.Item>
                      </Descriptions>
                      <ProfileForm user={user} />
                    </Flex>
                  ),
                },
                { key: 'security', label: '账户安全', children: <PasswordForm /> },
              ]}
            />
          </Card>
        </Col>
      </Row>
    </Flex>
  );
}
