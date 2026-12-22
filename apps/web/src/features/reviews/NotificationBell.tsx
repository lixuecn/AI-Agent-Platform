import { BellOutlined } from '@ant-design/icons';
import { Badge, Button, Dropdown, Typography } from 'antd';
import dayjs from 'dayjs';
import { useNavigate } from 'react-router-dom';
import { useNotifications, useReadNotification } from './api';

/** 站内通知（16 REQ-004 最小实现）：待验收提醒与转人工处理 */
export function NotificationBell() {
  const q = useNotifications(true);
  const read = useReadNotification();
  const navigate = useNavigate();
  const items = q.data?.items ?? [];
  return (
    <Dropdown
      trigger={['click']}
      menu={{
        items:
          items.length === 0
            ? [{ key: 'empty', label: '暂无通知', disabled: true }]
            : items.slice(0, 10).map((n) => ({
                key: n.id,
                label: (
                  <div style={{ maxWidth: 320, opacity: n.readAt ? 0.6 : 1 }}>
                    <Typography.Text strong>{n.title}</Typography.Text>
                    <div style={{ whiteSpace: 'normal' }}>{n.body}</div>
                    <Typography.Text type="secondary">
                      {dayjs(n.createdAt).format('MM-DD HH:mm')}
                    </Typography.Text>
                  </div>
                ),
              })),
        onClick: ({ key }) => {
          const n = items.find((i) => i.id === key);
          if (!n) return;
          if (!n.readAt) read.mutate(n.id);
          if (n.jobId) navigate(`/jobs/${n.jobId}`);
        },
      }}
    >
      <Button type="text" aria-label="通知" data-testid="notifications">
        <Badge count={q.data?.unread ?? 0} size="small">
          <BellOutlined />
        </Badge>
      </Button>
    </Dropdown>
  );
}
