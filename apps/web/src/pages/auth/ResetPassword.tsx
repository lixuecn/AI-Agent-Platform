import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Alert, Button, Form, Result } from 'antd';
import { useForm } from 'react-hook-form';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { z } from 'zod';
import { passwordSchema } from '@agent-studio/contracts';
import { api } from '../../lib/api-client';
import { usePageTitle } from '../../lib/use-page-title';
import { applyServerErrors, errorMessage, TextField } from '../../features/auth/form';
import { setSessionUser } from '../../features/auth/session';
import { AuthCard } from './AuthCard';

const schema = z
  .object({ newPassword: passwordSchema, confirm: z.string() })
  .refine((v) => v.newPassword === v.confirm, {
    path: ['confirm'],
    message: '两次输入的密码不一致',
  });
type Values = z.infer<typeof schema>;

export function ResetPassword() {
  usePageTitle('重置密码');
  const [params] = useSearchParams();
  // 读取后立即从地址栏移除令牌，避免后续请求的 Referer 与浏览器历史中带上它
  const [token] = useState(() => params.get('token') ?? '');
  useEffect(() => {
    if (params.has('token'))
      window.history.replaceState(window.history.state, '', '/reset-password');
  }, [params]);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { control, handleSubmit, setError } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { newPassword: '', confirm: '' },
  });
  const mutation = useMutation({
    mutationFn: (v: Values) =>
      api.post('/auth/password/reset', { token, newPassword: v.newPassword }),
    onSuccess: () => {
      // 重置会撤销该用户的全部会话：清掉缓存的登录状态与用户数据，否则登录页会用旧缓存直接跳转工作台，
      // 换账号登录后也可能读到上一个用户的缓存（17 CR S2）
      setSessionUser(queryClient, null);
      navigate('/login?reset=1', { replace: true });
    },
    onError: (err) => applyServerErrors(err, setError),
  });

  if (!token) {
    return (
      <Result
        status="warning"
        title="重置链接无效"
        extra={<Link to="/forgot-password">重新申请</Link>}
      />
    );
  }
  return (
    <AuthCard title="设置新密码" subtitle="新密码需 8–128 位，包含字母和数字">
      {mutation.isError && (
        <Alert
          type="error"
          showIcon
          role="alert"
          style={{ marginBottom: 16 }}
          title={errorMessage(mutation.error)}
          action={<Link to="/forgot-password">重新申请</Link>}
        />
      )}
      <Form
        layout="vertical"
        requiredMark={false}
        onFinish={handleSubmit((v) => mutation.mutate(v))}
      >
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
        <Button type="primary" htmlType="submit" block size="large" loading={mutation.isPending}>
          重置密码
        </Button>
      </Form>
    </AuthCard>
  );
}
