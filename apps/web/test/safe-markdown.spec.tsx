import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { artifactPreviewKind } from '@agent-studio/contracts';
import { SafeMarkdown } from '../src/features/runs/SafeMarkdown';

describe('14 REQ-004.04 外部文本安全渲染', () => {
  it('HTML 与脚本不被解析执行；外部图片不自动加载，渲染为链接；链接带 noopener noreferrer', () => {
    const { container } = render(
      <SafeMarkdown
        text={[
          '# 标题',
          '<script>window.__x = 1</script><img src="https://evil.example/a.png" onerror="alert(1)">',
          '![猫](https://img.example/cat.png)',
          '[官网](https://example.com) [坏链接](javascript:alert(1))',
        ].join('\n\n')}
      />,
    );
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect((window as unknown as { __x?: number }).__x).toBeUndefined();
    expect(screen.getByRole('heading', { name: '标题' })).toBeInTheDocument();
    const img = screen.getByTestId('md-image-link');
    expect(img).toHaveAttribute('href', 'https://img.example/cat.png');
    expect(img.textContent).toContain('猫');
    const link = screen.getByRole('link', { name: '官网' });
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener noreferrer'));
    expect(link).toHaveAttribute('target', '_blank');
    expect(screen.queryByRole('link', { name: '坏链接' })).toBeNull();
    expect(container.innerHTML).not.toContain('javascript:');
  });

  it('REQ-005.03 预览方式：图片、Markdown、≤ 1 MB 文本类可预览，其余只能下载', () => {
    expect(artifactPreviewKind('image/png', 10)).toBe('image');
    expect(artifactPreviewKind('text/markdown', 10)).toBe('markdown');
    expect(artifactPreviewKind('application/json', 10)).toBe('text');
    expect(artifactPreviewKind('text/csv', 2 * 1024 * 1024)).toBe('none');
    expect(artifactPreviewKind('application/pdf', 10)).toBe('none');
  });
});
