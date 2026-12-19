import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { Empty, ErrorState, Forbidden, Loading } from '../src/components/state';
import { ApiError } from '../src/lib/api-client';

describe('page state components', () => {
  it('renders loading', () => {
    render(<Loading />);
    expect(screen.getByRole('status')).toHaveTextContent('加载中…');
  });

  it('renders empty', () => {
    render(<Empty />);
    expect(screen.getByText('暂无数据')).toBeInTheDocument();
  });

  it('renders error with requestId and retry', async () => {
    const onRetry = vi.fn();
    render(
      <ErrorState
        error={new ApiError(500, 'INTERNAL_ERROR', '服务出错', 'req-123')}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByText('服务出错')).toBeInTheDocument();
    expect(screen.getByText('请求 ID：req-123')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /重\s*试/ }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('renders forbidden', () => {
    render(<Forbidden />);
    expect(screen.getByText('无权限')).toBeInTheDocument();
  });
});
