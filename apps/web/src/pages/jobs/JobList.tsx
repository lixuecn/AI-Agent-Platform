import { PlusOutlined } from '@ant-design/icons';
import { Button, Card, DatePicker, Flex, Input, Select, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  JOB_STATUSES,
  type JobStatus,
  type JobSummaryView,
  RUN_STATUS_LABELS,
  RUN_STATUSES,
} from '@agent-studio/contracts';
import { Empty, ErrorState } from '../../components/state';
import { useJobList } from '../../features/jobs/api';
import { JOB_STATUS_LABELS, jobStatusTag } from '../../features/jobs/labels';
import { isoRange, parseDayRange, withDayRange } from '../../lib/day-range';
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

const pick = <T extends string>(all: readonly T[], v: string | null) =>
  all.includes(v as T) ? (v as T) : undefined;

/**
 * 我的任务（13 REQ-014.02）。状态、执行状态与创建日期范围同步网址（17：工作台卡片跳转到这里，
 * 显示的总数与卡片一致）。
 */
export function JobList() {
  usePageTitle('Jobs 大厅');
  const [keyword, setKeyword] = useState<string>();
  const [params, setParams] = useSearchParams();
  const status = pick(JOB_STATUSES, params.get('status'));
  const runStatus = pick(RUN_STATUSES, params.get('runStatus'));
  const range = parseDayRange(params);
  const setParam = (key: string, value: string | undefined) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );
  const q = useJobList({ keyword, status, runStatus, ...isoRange(range) });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const total = q.data?.pages[0]?.total;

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
            onChange={(v) => setParam('status', v)}
            aria-label="状态筛选"
            options={JOB_STATUSES.map((s) => ({ value: s, label: JOB_STATUS_LABELS[s] }))}
          />
          {runStatus && (
            <Tag
              closable
              onClose={() => setParam('runStatus', undefined)}
              style={{ alignSelf: 'center' }}
            >
              执行状态：{RUN_STATUS_LABELS[runStatus]}
            </Tag>
          )}
          <DatePicker.RangePicker
            aria-label="创建日期范围"
            value={range}
            onChange={(v) => setParams((prev) => withDayRange(prev, v), { replace: true })}
          />
          {total !== undefined && (
            <Typography.Text
              type="secondary"
              style={{ alignSelf: 'center' }}
              data-testid="jobs-total"
            >
              共 {total} 个
            </Typography.Text>
          )}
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
