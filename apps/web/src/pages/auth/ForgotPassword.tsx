import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { Alert, Button, Form, Result } from 'antd';
import { useForm } from 'react-hook-form';
import { Link } from 'react-router-dom';
import { forgotPasswordSchema, type ForgotPasswordInput } from '@agent-studio/contracts';
import { api } from '../../lib/api-client';
import { usePageTitle } from '../../lib/use-page-title';
import { errorMessage, TextField } from '../../features/auth/form';
import { AuthCard } from './AuthCard';

export function ForgotPassword() {
  usePageTitle('找回密码');
  const { control, handleSubmit } = useForm<ForgotPasswordInput>({
    resolver: zodResolver(forgotPasswordSchema),
    defaultValues: { email: '' },
  });
  const mutation = useMutation({
    mutationFn: (v: ForgotPasswordInput) => api.post('/auth/password/forgot', v),
  });

  if (mutation.isSuccess) {
    return (
      <Result
        status="success"
        title="请查收邮件"
        subTitle="如果该邮箱已注册，我们已发送重置链接，30 分钟内有效。"
        extra={<Link to="/login">返回登录</Link>}
      />
    );
  }
  return (
    <AuthCard
      title="找回密码"
      subtitle="输入注册邮箱，我们会发送重置链接"
      footer={<Link to="/login">返回登录</Link>}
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
        onFinish={handleSubmit((v) => mutation.mutate(v))}
      >
        <TextField
          control={control}
          name="email"
          label="注册邮箱"
          type="email"
          autoComplete="email"
        />
        <Button type="primary" htmlType="submit" block size="large" loading={mutation.isPending}>
          发送重置链接
        </Button>
      </Form>
    </AuthCard>
  );
}
