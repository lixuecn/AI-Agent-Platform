import { DownloadOutlined, EyeOutlined } from '@ant-design/icons';
import { Alert, Button, Card, Empty, Flex, Image, Modal, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { ArtifactView } from '@agent-studio/contracts';
import { API_PREFIX } from '../../lib/api-client';
import { SafeMarkdown } from './SafeMarkdown';

const downloadUrl = (id: string, inline = false) =>
  `${API_PREFIX}/artifacts/${encodeURIComponent(id)}/download${inline ? '?inline=1' : ''}`;

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 文本类预览：经授权下载接口读取文本，只作文本或安全 Markdown 渲染，不执行。 */
function TextPreview({ a }: { a: ArtifactView }) {
  const text = useQuery({
    queryKey: ['artifact-text', a.id],
    queryFn: async () => {
      const res = await fetch(downloadUrl(a.id), { credentials: 'same-origin' });
      if (!res.ok) throw new Error(res.status === 410 ? '产物文件已不存在' : '读取失败');
      return res.text();
    },
    staleTime: Infinity,
    retry: false,
  });
  if (text.isLoading) return <Typography.Text type="secondary">加载中…</Typography.Text>;
  if (text.error) return <Alert type="error" showIcon message={(text.error as Error).message} />;
  if (a.preview === 'markdown')
    return <SafeMarkdown text={text.data!} testId="artifact-markdown" />;
  let shown = text.data!;
  if (a.mimeType === 'application/json') {
    try {
      shown = JSON.stringify(JSON.parse(shown), null, 2);
    } catch {
      /* 原样显示 */
    }
  }
  return (
    <pre className="artifact-text" data-testid="artifact-text">
      {shown}
    </pre>
  );
}

/** 产物列表（14 REQ-005）：图片预览、文本 ≤ 1 MB 页面预览，其余只能下载。 */
export function ArtifactList({ items }: { items: ArtifactView[] }) {
  const [preview, setPreview] = useState<ArtifactView | null>(null);
  if (items.length === 0)
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无可用产物" />;
  return (
    <Flex vertical gap={8} data-testid="artifact-list">
      {items.map((a) => (
        <Card key={a.id} size="small">
          <Flex gap={12} align="center" wrap>
            {a.preview === 'image' && (
              <Image
                src={downloadUrl(a.id, true)}
                alt={a.name}
                width={64}
                height={64}
                style={{ objectFit: 'contain' }}
                data-testid="artifact-image"
              />
            )}
            <Flex vertical style={{ flex: 1, minWidth: 160 }}>
              <Typography.Text strong>{a.name}</Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {a.mimeType} · {formatSize(a.size)}
                {a.width && a.height ? ` · ${a.width}×${a.height}` : ''} · 节点 {a.nodeKey}
              </Typography.Text>
            </Flex>
            {(a.preview === 'markdown' || a.preview === 'text') && (
              <Button icon={<EyeOutlined />} onClick={() => setPreview(a)}>
                预览
              </Button>
            )}
            <Button icon={<DownloadOutlined />} href={downloadUrl(a.id)} download={a.name}>
              下载
            </Button>
          </Flex>
        </Card>
      ))}
      <Modal
        open={!!preview}
        title={preview?.name}
        footer={null}
        width={760}
        onCancel={() => setPreview(null)}
        destroyOnHidden
      >
        {preview && <TextPreview a={preview} />}
      </Modal>
    </Flex>
  );
}
