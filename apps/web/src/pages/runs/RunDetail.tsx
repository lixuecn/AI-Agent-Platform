import { Card, Flex, Typography } from 'antd';
import { Link, useParams } from 'react-router-dom';
import { ErrorState, Loading } from '../../components/state';
import { LiveRunPanel } from '../../features/runs/LiveRunPanel';
import { SwitchRequests } from '../../features/runs/SwitchRequests';
import { useLiveRun } from '../../features/runs/useLiveRun';
import { usePageTitle } from '../../lib/use-page-title';

/** 单次执行详情（14 REQ-004，PRD §6 /runs/:id）：实时状态、进度、日志与产物。 */
export function RunDetail() {
  const { id = '' } = useParams();
  const { run, events, stream } = useLiveRun(id);
  usePageTitle(run.data ? `第 ${run.data.runNo} 次执行` : '执行详情');
  if (run.isLoading) return <Loading />;
  if (run.error) return <ErrorState error={run.error} onRetry={() => void run.refetch()} />;
  const r = run.data!;
  return (
    <Flex vertical gap={16} style={{ maxWidth: 960 }}>
      <Flex justify="space-between" align="center" wrap gap={12}>
        <Typography.Title level={3} style={{ margin: 0 }}>
          第 {r.runNo} 次执行
        </Typography.Title>
        <Link to={`/jobs/${r.jobId}`}>返回任务</Link>
      </Flex>
      <SwitchRequests jobId={r.jobId} runId={r.id} requests={r.switchRequests ?? []} />
      <Card className="glass">
        <LiveRunPanel run={r} events={events} stream={stream} />
      </Card>
    </Flex>
  );
}
