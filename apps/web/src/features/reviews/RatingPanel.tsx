import { Alert, Button, Card, Flex, Input, Rate, Typography } from 'antd';
import dayjs from 'dayjs';
import { useState } from 'react';
import { type JobRatingView, RATING_LIMITS } from '@agent-studio/contracts';
import { ErrorState, Loading } from '../../components/state';
import { ApiError } from '../../lib/api-client';
import { useJobRatings, useRate } from './api';

function RatingRow({ jobId, r }: { jobId: string; r: JobRatingView }) {
  const rate = useRate(jobId);
  const [stars, setStars] = useState(r.rating ?? 0);
  const [comment, setComment] = useState(r.comment);
  const [editing, setEditing] = useState(r.reviewId === null);
  const readOnly = !editing || !r.canEdit;
  return (
    <Flex vertical gap={8} data-testid={`rating-${r.agentId}`}>
      <Flex align="center" gap={12} wrap>
        <Typography.Text strong>{r.agentName}</Typography.Text>
        <Rate value={stars} onChange={setStars} disabled={readOnly} aria-label="评分" />
        {r.reviewId && !editing && r.canEdit && (
          <Button size="small" type="link" onClick={() => setEditing(true)}>
            修改
          </Button>
        )}
        {r.editableUntil && (
          <Typography.Text type="secondary">
            {r.canEdit ? `${dayjs(r.editableUntil).format('YYYY-MM-DD')} 前可修改` : '已不可修改'}
          </Typography.Text>
        )}
      </Flex>
      {readOnly ? (
        r.comment && (
          <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', margin: 0 }}>
            {r.comment}
          </Typography.Paragraph>
        )
      ) : (
        <>
          <Input.TextArea
            rows={3}
            value={comment}
            maxLength={RATING_LIMITS.commentMax}
            showCount
            placeholder="说说使用体验（可选）"
            onChange={(e) => setComment(e.target.value)}
          />
          {rate.error instanceof ApiError && (
            <Alert type="error" showIcon message={rate.error.message} />
          )}
          <Flex gap={8}>
            <Button
              type="primary"
              disabled={stars < 1}
              loading={rate.isPending}
              onClick={() =>
                rate
                  .mutateAsync({ agentId: r.agentId, rating: stars, comment })
                  .then(() => setEditing(false))
                  .catch(() => {})
              }
            >
              {r.reviewId ? '保存修改' : '提交评价'}
            </Button>
            {r.reviewId && (
              <Button
                onClick={() => {
                  setStars(r.rating ?? 0);
                  setComment(r.comment);
                  setEditing(false);
                }}
              >
                取消
              </Button>
            )}
          </Flex>
        </>
      )}
    </Flex>
  );
}

/** 评价（16 REQ-005/007）：任务完成后对每个实际交付的服务评价一条，30 天内可修改。 */
export function RatingPanel({ jobId }: { jobId: string }) {
  const q = useJobRatings(jobId, true);
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  if (!q.data || q.data.length === 0) return null;
  return (
    <Card className="glass" title="评价服务" data-testid="rating-panel">
      <Flex vertical gap={16}>
        {q.data.map((r) => (
          <RatingRow key={`${r.agentId}:${r.reviewId ?? ''}`} jobId={jobId} r={r} />
        ))}
      </Flex>
    </Card>
  );
}
