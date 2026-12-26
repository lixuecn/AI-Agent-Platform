import { Alert, Button, Card, Descriptions, Flex, Popconfirm, Table, Tag, Typography } from 'antd';
import dayjs from 'dayjs';
import { useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type { QuoteView, RunView } from '@agent-studio/contracts';
import { ErrorState, Loading } from '../../components/state';
import {
  newIdempotencyKey,
  requestRetryQuote,
  useCancelRun,
  useJob,
} from '../../features/jobs/api';
import { jobStatusTag, RUN_STATUS_COLORS, RUN_STATUS_LABELS } from '../../features/jobs/labels';
import { LiveRunPanel } from '../../features/runs/LiveRunPanel';
import { SwitchRequests } from '../../features/runs/SwitchRequests';
import { useLiveRun } from '../../features/runs/useLiveRun';
import { QuoteConfirm } from '../../features/jobs/QuoteConfirm';
import { AcceptancePanel } from '../../features/reviews/AcceptancePanel';
import { RatingPanel } from '../../features/reviews/RatingPanel';
import { ApiError } from '../../lib/api-client';
import { usePageTitle } from '../../lib/use-page-title';

const time = (t: string | null) => (t ? dayjs(t).format('YYYY-MM-DD HH:mm:ss') : '—');

/** 任务详情（13 REQ-014.02；当前执行实时推送、日志与产物见 14 REQ-004/005）。 */
export function JobDetail() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const job = useJob(id);
  const { run, events, stream } = useLiveRun(job.data?.currentRunId, id);
  const cancel = useCancelRun(id);
  const [retryQuote, setRetryQuote] = useState<QuoteView | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  // 一次重新报价操作用同一个幂等键：网络失败后再点仍是同一请求，可重放已生成的报价（CR 第 3 轮 N-08）；
  // 拿到报价后清除，报价过期后的“重新报价”是新的操作
  const retryKey = useRef<string | null>(null);
  usePageTitle(job.data?.title ?? '任务详情');

  if (job.isLoading) return <Loading />;
  if (job.error) return <ErrorState error={job.error} onRetry={() => void job.refetch()} />;
  const j = job.data!;
  const statusTag = jobStatusTag(j.status, j.currentRunStatus);

  const startRetry = async () => {
    setRetrying(true);
    setRetryError(null);
    try {
      retryKey.current ??= newIdempotencyKey();
      setRetryQuote(await requestRetryQuote(j.id, retryKey.current));
      retryKey.current = null;
    } catch (e) {
      setRetryError(e instanceof ApiError ? e.message : '重新报价失败');
    } finally {
      setRetrying(false);
    }
  };

  return (
    <Flex vertical gap={16} style={{ maxWidth: 960 }}>
      <Flex justify="space-between" align="center" wrap gap={12}>
        <Typography.Title level={3} style={{ margin: 0 }}>
          {j.title}{' '}
          <Tag color={statusTag.color} data-testid="job-status">
            {statusTag.label}
          </Tag>
        </Typography.Title>
        <Flex gap={8}>
          {j.canCancel && j.currentRunId && (
            <Popconfirm
              title="取消任务？"
              description="未交付不收费；已发出的请求会等待结束，服务方可能仍在执行。"
              okText="取消任务"
              cancelText="再想想"
              onConfirm={() => cancel.mutate(j.currentRunId!)}
            >
              <Button danger loading={cancel.isPending}>
                取消任务
              </Button>
            </Popconfirm>
          )}
          {j.canRetry && !retryQuote && (
            <Button loading={retrying} onClick={() => void startRetry()}>
              重新执行
            </Button>
          )}
        </Flex>
      </Flex>
      {cancel.error instanceof ApiError && (
        <Alert type="error" showIcon message={cancel.error.message} />
      )}
      {retryError && <Alert type="error" showIcon message={retryError} />}
      {retryQuote && (
        <QuoteConfirm
          quote={retryQuote}
          onAccepted={() => {
            setRetryQuote(null);
            void job.refetch();
            navigate(`/jobs/${j.id}`, { replace: true });
          }}
          onRequote={() => {
            setRetryQuote(null);
            void startRetry();
          }}
        />
      )}
      <Card className="glass">
        <Descriptions size="small" column={{ xs: 1, sm: 2 }}>
          <Descriptions.Item label="执行方式">
            {j.mode === 'agent' ? '指定服务' : j.mode === 'template' ? '工作流模板' : '自动匹配'}
          </Descriptions.Item>
          <Descriptions.Item label="服务">{j.agentNames.join('、') || '—'}</Descriptions.Item>
          <Descriptions.Item label="预算">{j.budgetCredits} 积分</Descriptions.Item>
          <Descriptions.Item label="报价合计">{j.quotedTotalCredits} 积分</Descriptions.Item>
          <Descriptions.Item label="创建时间">{time(j.createdAt)}</Descriptions.Item>
          <Descriptions.Item label="附件">
            {j.attachments.map((a) => a.filename).join('、') || '无'}
          </Descriptions.Item>
          <Descriptions.Item label="需求描述" span={2}>
            <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', margin: 0 }}>
              {j.description}
            </Typography.Paragraph>
          </Descriptions.Item>
          <Descriptions.Item label="输入" span={2}>
            <Typography.Text code style={{ whiteSpace: 'pre-wrap' }}>
              {JSON.stringify(j.input, null, 2)}
            </Typography.Text>
          </Descriptions.Item>
        </Descriptions>
      </Card>
      {/* 16：待验收、已拒绝或人工处理中显示验收面板；完成后显示评价 */}
      {['REVIEWING', 'COMPLETED', 'FAILED'].includes(j.status) && (
        <AcceptancePanel
          jobId={j.id}
          reviewing={j.status === 'REVIEWING'}
          currentRunId={j.currentRunId}
        />
      )}
      {j.status === 'COMPLETED' && <RatingPanel jobId={j.id} />}
      {j.runs.length > 1 && (
        <Card className="glass" title="执行历史" size="small">
          <Table
            size="small"
            rowKey="id"
            pagination={false}
            dataSource={j.runs}
            columns={[
              {
                title: '次数',
                dataIndex: 'runNo',
                width: 70,
                render: (no: number, r: { id: string }) => <Link to={`/runs/${r.id}`}>{no}</Link>,
              },
              {
                title: '状态',
                dataIndex: 'status',
                render: (s: RunView['status']) => (
                  <Tag color={RUN_STATUS_COLORS[s]}>{RUN_STATUS_LABELS[s]}</Tag>
                ),
              },
              { title: '创建', dataIndex: 'createdAt', render: time },
              { title: '结束', dataIndex: 'finishedAt', render: time },
            ]}
          />
        </Card>
      )}
      {run.data && (
        <SwitchRequests
          jobId={j.id}
          runId={run.data.id}
          requests={run.data.switchRequests ?? []}
        />
      )}
      <Card className="glass" title="当前执行">
        {run.isLoading ? (
          <Loading />
        ) : run.error ? (
          <ErrorState error={run.error} onRetry={() => void run.refetch()} />
        ) : run.data ? (
          <LiveRunPanel run={run.data} events={events} stream={stream} />
        ) : null}
      </Card>
    </Flex>
  );
}
