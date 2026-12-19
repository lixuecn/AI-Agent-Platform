import { RocketOutlined } from '@ant-design/icons';
import { Button, Card, Flex, Typography } from 'antd';
import { Link } from 'react-router-dom';
import { usePageTitle } from '../lib/use-page-title';

export function ComingSoon({ title }: { title: string }) {
  usePageTitle(title);
  return (
    <Flex vertical gap={24}>
      <Typography.Title level={2} style={{ margin: 0 }}>
        {title}
      </Typography.Title>
      <Card className="soft-card" styles={{ body: { padding: '64px 24px' } }}>
        <Flex vertical align="center" gap={12} style={{ textAlign: 'center' }}>
          <span
            className="feature-icon"
            style={{ width: 64, height: 64, fontSize: 28, borderRadius: 18 }}
          >
            <RocketOutlined />
          </span>
          <Typography.Title level={4} style={{ margin: '8px 0 0' }}>
            建设中
          </Typography.Title>
          <Typography.Text type="secondary">这个功能正在开发，很快就会和你见面。</Typography.Text>
          <Link to="/" style={{ marginTop: 8 }}>
            <Button>返回首页</Button>
          </Link>
        </Flex>
      </Card>
    </Flex>
  );
}
