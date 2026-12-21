import { PlusOutlined } from '@ant-design/icons';
import { Button, Card, Flex, Input, Select, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { JOB_STATUSES, type JobStatus, type JobSummaryView } from '@agent-studio/contracts';
import { Empty, ErrorState } from '../../components/state';
import { useJobList } from '../../features/jobs/api';
import { JOB_STATUS_LABELS, jobStatusTag } from '../../features/jobs/labels';
import { usePageTitle } from '../../lib/use-page-title';

const columns: ColumnsType<JobSummaryView> = [
  {
    title: '任务',
    dataIndex: 'title',
    render: (t: string, j) => <Link to={`/jobs/${j.id}`}>{t}</Link>,
  },
  {
    title: '状态',
    dataIndex: 'status',
    width: 110,
    render: (s: JobStatus, j) => {
      const tag = jobStatusTag(s, j.currentRunStatus);
      return <Tag color={tag.color}>{tag.label}</Tag>;
    },
  },
  {
    title: '服务',
    dataIndex: 'agentNames',
    render: (names: string[]) => names.join('、') || '—',
  },
  {
    title: '报价 / 预算',
    key: 'credits',
    width: 140,
    align: 'right',
    render: (_: unknown, j) => `${j.quotedTotalCredits} / ${j.budgetCredits}`,
  },
  {
    title: '创建时间',
    dataIndex: 'createdAt',
    width: 170,
    render: (t: string) => dayjs(t).format('YYYY-MM-DD HH:mm'),
  },
];

/** 我的任务（13 REQ-014.02）。 */
export function JobList() {
  usePageTitle('Jobs 大厅');
  const [keyword, setKeyword] = useState<string>();
  const [status, setStatus] = useState<JobStatus>();
  const q = useJobList({ keyword, status });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <Flex vertical gap={16}>
      <Flex justify="space-between" align="center" wrap gap={12}>
        <Typography.Title level={3} style={{ margin: 0 }}>
          我的任务
        </Typography.Title>
        <Link to="/jobs/new">
          <Button type="primary" icon={<PlusOutlined />}>
            发布任务
          </Button>
        </Link>
      </Flex>
      <Card className="glass">
        <Flex gap={12} wrap style={{ marginBottom: 16 }}>
          <Input.Search
            placeholder="搜索标题或描述"
            allowClear
            style={{ maxWidth: 280 }}
            onSearch={(v) => setKeyword(v.trim() || undefined)}
          />
          <Select<JobStatus>
            allowClear
            placeholder="全部状态"
            style={{ width: 160 }}
            value={status}
            onChange={setStatus}
            aria-label="状态筛选"
            options={JOB_STATUSES.map((s) => ({ value: s, label: JOB_STATUS_LABELS[s] }))}
          />
        </Flex>
        {q.error ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <>
            <Table<JobSummaryView>
              rowKey="id"
              columns={columns}
              dataSource={items}
              loading={q.isLoading}
              pagination={false}
              locale={{ emptyText: <Empty description="还没有任务" /> }}
              scroll={{ x: 720 }}
            />
            {q.hasNextPage && (
              <Flex justify="center" style={{ marginTop: 16 }}>
                <Button loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
                  加载更多
                </Button>
              </Flex>
            )}
          </>
        )}
      </Card>
    </Flex>
  );
}
