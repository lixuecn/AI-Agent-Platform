import { Alert, Button, Flex, Input, Modal, Rate, Typography } from 'antd';
import dayjs from 'dayjs';
import { useState } from 'react';
import {
  type AgentReviewsView,
  type AgentReviewView,
  RATING_LIMITS,
} from '@agent-studio/contracts';
import { ApiError } from '../../lib/api-client';
import { useSession } from '../auth/session';
import { fetchAgentReviews, reportReview } from './api';

function ReportButton({ review }: { review: AgentReviewView }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [state, setState] = useState<'idle' | 'sending' | 'done'>('idle');
  const [error, setError] = useState<string | null>(null);
  if (state === 'done') return <Typography.Text type="secondary">已举报</Typography.Text>;
  return (
    <>
      <Button size="small" type="link" onClick={() => setOpen(true)}>
        举报
      </Button>
      <Modal
        title="举报评价"
        open={open}
        okText="提交"
        cancelText="取消"
        okButtonProps={{ disabled: reason.trim().length === 0 }}
        confirmLoading={state === 'sending'}
        onCancel={() => setOpen(false)}
        onOk={() => {
          setState('sending');
          setError(null);
          reportReview(review.id, reason.trim())
            .then(() => {
              setState('done');
              setOpen(false);
            })
            .catch((e: unknown) => {
              setState('idle');
              setError(e instanceof ApiError ? e.message : '举报失败');
            });
        }}
      >
        <Input.TextArea
          rows={3}
          value={reason}
          maxLength={RATING_LIMITS.reportReasonMax}
          showCount
          placeholder="请说明举报原因"
          onChange={(e) => setReason(e.target.value)}
        />
        {error && <Alert type="error" showIcon message={error} style={{ marginTop: 8 }} />}
      </Modal>
    </>
  );
}

/** 服务详情的用户评价（16 REQ-005）：第一页随详情返回，“加载更多”按游标取后续页；纯文本展示。 */
export function AgentReviews({ agentId, first }: { agentId: string; first: AgentReviewsView }) {
  const { user } = useSession();
  const [more, setMore] = useState<AgentReviewView[]>([]);
  const [cursor, setCursor] = useState(first.nextCursor);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const items = [...first.items, ...more];
  const s = first.stats;
  return (
    <Flex vertical gap={12} data-testid="agent-reviews">
      <Typography.Text type="secondary">
        {s.trusted && s.value !== null
          ? `近 ${s.windowDays} 天平均 ${s.value.toFixed(1)} 分（${s.sampleCount} 条）`
          : `暂无可信评分（近 ${s.windowDays} 天 ${s.sampleCount} 条，至少 ${RATING_LIMITS.minSamples} 条）`}
      </Typography.Text>
      {items.length === 0 && <Typography.Text type="secondary">暂无评价</Typography.Text>}
      {items.map((r) => (
        <Flex key={r.id} vertical gap={4} className="review-item">
          <Flex align="center" gap={8} wrap>
            <Rate disabled value={r.rating} style={{ fontSize: 14 }} />
            <Typography.Text>{r.reviewerName}</Typography.Text>
            <Typography.Text type="secondary">
              {dayjs(r.createdAt).format('YYYY-MM-DD')}
            </Typography.Text>
            {user && <ReportButton review={r} />}
          </Flex>
          {r.comment && (
            <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', margin: 0 }}>
              {r.comment}
            </Typography.Paragraph>
          )}
        </Flex>
      ))}
      {error && <Alert type="error" showIcon message={error} />}
      {cursor && (
        <Button
          loading={loading}
          onClick={() => {
            setLoading(true);
            setError(null);
            fetchAgentReviews(agentId, cursor)
              .then((page) => {
                setMore((m) => [
                  ...m,
                  ...page.items.filter((i) => !items.some((x) => x.id === i.id)),
                ]);
                setCursor(page.nextCursor);
              })
              .catch((e: unknown) => setError(e instanceof ApiError ? e.message : '加载失败'))
              .finally(() => setLoading(false));
          }}
        >
          加载更多
        </Button>
      )}
    </Flex>
  );
}
