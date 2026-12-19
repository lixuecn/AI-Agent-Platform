import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { Alert, Button, Form } from 'antd';
import { useForm } from 'react-hook-form';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { loginSchema, type LoginInput, type UserSummary } from '@agent-studio/contracts';
import { api } from '../../lib/api-client';
import { usePageTitle } from '../../lib/use-page-title';
import { applyServerErrors, errorMessage, TextField } from '../../features/auth/form';
import { safeReturnTo } from '../../features/auth/return-to';
import { useSession, useSetSession } from '../../features/auth/session';
import { AuthCard } from './AuthCard';

export function Login() {
  usePageTitle('登录');
  const [params] = useSearchParams();
  const returnTo = safeReturnTo(params.get('returnTo'));
  const navigate = useNavigate();
  const { user } = useSession();
  const setSession = useSetSession();
  const { control, handleSubmit, setError } = useForm<LoginInput>({
    resolver: zodResolver(loginSchema),
    defaultValues: { email: '', password: '' },
  });
  const mutation = useMutation({
    mutationFn: (values: LoginInput) => api.post<UserSummary>('/auth/login', values),
    onSuccess: (me) => {
      setSession(me);
      navigate(returnTo, { replace: true });
    },
    onError: (err) => applyServerErrors(err, setError),
  });

  if (user && !mutation.isPending) return <Navigate to={returnTo} replace />;

  return (
    <AuthCard
      title="登录"
      subtitle="欢迎回来，登录后继续你的任务"
      footer={
        <>
          还没有账号？<Link to={`/register?returnTo=${encodeURIComponent(returnTo)}`}>注册</Link>
          <span style={{ float: 'right' }}>
            <Link to="/forgot-password">忘记密码</Link>
          </span>
        </>
      }
    >
      {params.get('reset') === '1' && (
        <Alert
          type="success"
          showIcon
          title="密码已重置，请使用新密码登录"
          style={{ marginBottom: 16 }}
        />
      )}
      {mutation.isError && (
        <Alert
          type="error"
          showIcon
          title={errorMessage(mutation.error)}
          style={{ marginBottom: 16 }}
          role="alert"
        />
      )}
      <Form
        layout="vertical"
        onFinish={handleSubmit((v) => mutation.mutate(v))}
        requiredMark={false}
      >
        <TextField control={control} name="email" label="邮箱" type="email" autoComplete="email" />
        <TextField
          control={control}
          name="password"
          label="密码"
          type="password"
          autoComplete="current-password"
        />
        <Button type="primary" htmlType="submit" block size="large" loading={mutation.isPending}>
          登录
        </Button>
      </Form>
    </AuthCard>
  );
}
