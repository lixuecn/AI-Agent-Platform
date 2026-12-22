import { Typography } from 'antd';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

/**
 * 外部文本安全渲染（14 REQ-004.04）：
 * - 不解析原始 HTML（react-markdown 默认把 HTML 当文本），脚本不会执行；
 * - 链接只允许 http(s)/mailto，新窗口打开并带 rel="noopener noreferrer"；
 * - 图片不自动加载（避免向外部地址发请求），渲染为可点击的链接。
 */
const SAFE_PROTOCOL = /^(https?:|mailto:)/i;

const components: Components = {
  a: ({ href, children }) =>
    href && SAFE_PROTOCOL.test(href) ? (
      <a href={href} target="_blank" rel="noopener noreferrer nofollow">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ src, alt }) => {
    const url = typeof src === 'string' ? src : '';
    return SAFE_PROTOCOL.test(url) ? (
      <a href={url} target="_blank" rel="noopener noreferrer nofollow" data-testid="md-image-link">
        [图片：{alt || url}]
      </a>
    ) : (
      <span>[图片：{alt || '无效地址'}]</span>
    );
  },
};

export function SafeMarkdown({ text, testId }: { text: string; testId?: string }) {
  return (
    <Typography className="safe-markdown" data-testid={testId}>
      <Markdown remarkPlugins={[remarkGfm]} skipHtml components={components}>
        {text}
      </Markdown>
    </Typography>
  );
}
