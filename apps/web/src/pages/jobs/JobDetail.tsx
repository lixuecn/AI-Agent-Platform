import {
  Alert,
  Button,
  Card,
  Descriptions,
  Flex,
  Popconfirm,
  Table,
  Tag,
  Timeline,
  Typography,
} from 'antd';
import dayjs from 'dayjs';
import { useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import type { NodeRunView, QuoteView, RunView } from '@agent-studio/contracts';
import { ErrorState, Loading } from '../../components/state';
import {
  newIdempotencyKey,
  requestRetryQuote,
  useCancelRun,
  useJob,
  useRun,
} from '../../features/jobs/api';
import {
  EVENT_LABELS,
  HOLD_STATUS_LABELS,
  INVOCATION_STATUS_LABELS,
  jobStatusTag,
  NODE_STATUS_LABELS,
  RUN_STATUS_COLORS,
  RUN_STATUS_LABELS,
} from '../../features/jobs/labels';
import { QuoteConfirm } from '../../features/jobs/QuoteConfirm';
import { ApiError } from '../../lib/api-client';
import { usePageTitle } from '../../lib/use-page-title';

const time = (t: string | null) => (t ? dayjs(t).format('YYYY-MM-DD HH:mm:ss') : '—');

function NodeCard({ n }: { n: NodeRunView }) {
  const inv = n.invocation;
  return (
    <Card
      size="small"
      title={`${n.agentName} v${n.version}`}
      extra={<Tag>{NODE_STATUS_LABELS[n.status]}</Tag>}
    >
      <Flex vertical gap={8}>
        {n.errorMessage && (
          <Alert type="error" showIcon message={n.errorMessage} description={n.errorCode} />
        )}
        {n.outputText !== null && (
          <div>
            <Typography.Text type="secondary">
              结果{n.simulated ? '（模拟结果）' : ''}：
            </Typography.Text>
            <Typography.Paragraph
              style={{ whiteSpace: 'pre-wrap', marginTop: 4 }}
              data-testid="node-output"
            >
              {n.outputText}
            </Typography.Paragraph>
          </div>
        )}
        {n.artifacts.length > 0 && (
          <Typography.Text type="secondary">
            产物 {n.artifacts.length} 个（入库后可查看，见 14）
          </Typography.Text>
        )}
        {inv && (
          <Table
            size="small"
            rowKey="attemptNo"
            pagination={false}
            dataSource={inv.attempts}
            title={() => (
              <span>
                调用：{INVOCATION_STATUS_LABELS[inv.status]}
                {inv.externalTaskId
                  ? `，外部任务 ${inv.externalTaskId}，已查询 ${inv.pollCount} 次`
                  : ''}
              </span>
            )}
            columns={[
              { title: '尝试', dataIndex: 'attemptNo', width: 60 },
              {
                title: 'HTTP',
                dataIndex: 'statusCode',
                width: 70,
                render: (s: number | null) => s ?? '—',
              },
              { title: '错误', dataIndex: 'errorCode', render: (c: string | null) => c ?? '—' },
              {
                title: '耗时',
                dataIndex: 'latencyMs',
                width: 90,
                render: (ms: number | null) => (ms === null ? '—' : `${ms} ms`),
              },
              { title: '开始', dataIndex: 'startedAt', width: 170, render: time },
            ]}
          />
        )}
      </Flex>
    </Card>
  );
}

function RunPanel({ run }: { run: RunView }) {
  return (
    <Flex vertical gap={12}>
      {run.externalMayStillRun && (
        <Alert
          type="warning"
          showIcon
          message="已请求取消：服务方可能仍在执行，核对到最终状态后取消并退回冻结积分"
        />
      )}
      {run.status === 'UNKNOWN_OUTCOME' && (
        <Alert
          type="warning"
          showIcon
          message="结果不明：平台无法确认服务方是否已执行，冻结积分保持，等待人工核对"
        />
      )}
      <Descriptions size="small" bordered column={{ xs: 1, sm: 2 }}>
        <Descriptions.Item label="执行状态">
          <Tag color={RUN_STATUS_COLORS[run.status]}>{RUN_STATUS_LABELS[run.status]}</Tag>
        </Descriptions.Item>
        <Descriptions.Item label="第几次执行">{run.runNo}</Descriptions.Item>
        <Descriptions.Item label="报价合计">{run.cost.quotedTotal} 积分</Descriptions.Item>
        <Descriptions.Item label="冻结">
          {run.cost.held} 积分（{HOLD_STATUS_LABELS[run.cost.holdStatus] ?? run.cost.holdStatus}）
        </Descriptions.Item>
        <Descriptions.Item label="已结算">{run.cost.settled} 积分</Descriptions.Item>
        <Descriptions.Item label="已退回">{run.cost.released} 积分</Descriptions.Item>
        {run.errorMessage && (
          <Descriptions.Item label="错误" span={2}>
            {run.errorMessage}（{run.errorCode}）
          </Descriptions.Item>
        )}
      </Descriptions>
      {run.nodes.map((n) => (
        <NodeCard key={n.id} n={n} />
      ))}
      <Card size="small" title="事件">
        <Timeline
          items={run.events.map((e) => ({
            key: e.seq,
            children: (
              <span>
                {EVENT_LABELS[e.type] ?? e.type}
                {e.payload.message ? `：${e.payload.message}` : ''}
                <Typography.Text type="secondary" style={{ marginLeft: 8, fontSize: 12 }}>
                  {time(e.createdAt)}
                </Typography.Text>
              </span>
            ),
          }))}
        />
      </Card>
    </Flex>
  );
}

/** 任务详情基础版（13 REQ-014.02；实时推送与产物见 14）。 */
export function JobDetail() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const job = useJob(id);
  const run = useRun(job.data?.currentRunId);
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
            {j.mode === 'agent' ? '指定服务' : '自动匹配'}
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
      {j.runs.length > 1 && (
        <Card className="glass" title="执行历史" size="small">
          <Table
            size="small"
            rowKey="id"
            pagination={false}
            dataSource={j.runs}
            columns={[
              { title: '次数', dataIndex: 'runNo', width: 70 },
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
      <Card className="glass" title="当前执行">
        {run.isLoading ? (
          <Loading />
        ) : run.error ? (
          <ErrorState error={run.error} onRetry={() => void run.refetch()} />
        ) : run.data ? (
          <RunPanel run={run.data} />
        ) : null}
      </Card>
    </Flex>
  );
}
