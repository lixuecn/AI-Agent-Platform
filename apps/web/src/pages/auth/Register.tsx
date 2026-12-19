import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { Alert, Button, Form } from 'antd';
import { useForm } from 'react-hook-form';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { z } from 'zod';
import {
  nicknameSchema,
  registerSchema,
  type RegisterInput,
  type UserSummary,
} from '@agent-studio/contracts';

// 昵称选填：表单里留空等同于不填
const formSchema = registerSchema.extend({
  nickname: z.union([z.literal(''), nicknameSchema]).optional(),
});
type FormValues = z.input<typeof formSchema>;
import { api } from '../../lib/api-client';
import { usePageTitle } from '../../lib/use-page-title';
import { applyServerErrors, errorMessage, TextField } from '../../features/auth/form';
import { safeReturnTo } from '../../features/auth/return-to';
import { useSession, useSetSession } from '../../features/auth/session';
import { AuthCard } from './AuthCard';

export function Register() {
  usePageTitle('注册');
  const [params] = useSearchParams();
  const returnTo = safeReturnTo(params.get('returnTo'));
  const navigate = useNavigate();
  const { user } = useSession();
  const setSession = useSetSession();
  const { control, handleSubmit, setError } = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: { email: '', password: '', nickname: '' },
  });
  const mutation = useMutation({
    mutationFn: (values: RegisterInput) => api.post<UserSummary>('/auth/register', values),
    onSuccess: (me) => {
      setSession(me);
      navigate(returnTo, { replace: true });
    },
    onError: (err) => applyServerErrors(err, setError),
  });

  if (user && !mutation.isPending) return <Navigate to={returnTo} replace />;

  return (
    <AuthCard
      title="注册"
      subtitle="注册即可发布 Agent、提交任务"
      footer={
        <>
          已有账号？<Link to="/login">登录</Link>
        </>
      }
    >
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
        requiredMark={false}
        onFinish={handleSubmit((v) =>
          mutation.mutate({ ...v, nickname: v.nickname?.trim() ? v.nickname : undefined }),
        )}
      >
        <TextField control={control} name="email" label="邮箱" type="email" autoComplete="email" />
        <TextField
          control={control}
          name="password"
          label="密码"
          type="password"
          autoComplete="new-password"
          placeholder="8–128 位，包含字母和数字"
        />
        <TextField
          control={control}
          name="nickname"
          label="昵称（可选）"
          autoComplete="nickname"
          placeholder="默认使用邮箱 @ 前的部分"
        />
        <Button type="primary" htmlType="submit" block size="large" loading={mutation.isPending}>
          注册
        </Button>
      </Form>
    </AuthCard>
  );
}
