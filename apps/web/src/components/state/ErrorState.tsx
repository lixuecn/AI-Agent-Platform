import { Button, Result } from 'antd';
import { ApiError } from '../../lib/api-client';

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const message = error instanceof ApiError ? error.message : '加载失败，请稍后重试';
  const requestId = error instanceof ApiError ? error.requestId : undefined;
  return (
    <Result
      status="error"
      title="加载失败"
      subTitle={
        <>
          <div>{message}</div>
          {requestId && <div style={{ fontSize: 12, opacity: 0.7 }}>请求 ID：{requestId}</div>}
        </>
      }
      extra={onRetry && <Button onClick={onRetry}>重试</Button>}
    />
  );
}
