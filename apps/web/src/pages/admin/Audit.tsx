import { Button, Card, DatePicker, Flex, Input, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { AdminAuditEntry } from '@agent-studio/contracts';
import { Empty, ErrorState } from '../../components/state';
import { useAuditLogs } from '../../features/admin/api';
import { isoRange, useUrlDayRange } from '../../lib/day-range';
import {
  fmtTime,
  IdSearch,
  SectionTitle,
  ShortId,
  useFilterParams,
  UUID_RE as UUID,
} from './shared';

const resultOf = (m: Record<string, unknown>) =>
  typeof m.result === 'string' ? m.result : undefined;
const RESULT_COLORS: Record<string, string> = {
  SUCCEEDED: 'green',
  FAILED: 'red',
  FORBIDDEN: 'volcano',
  REPLAYED: 'blue',
};

/** 审计（18 REQ-009，ADMIN，只读）：按操作者、动作、对象与时间查询管理操作记录。 */
export function AdminAudit() {
  const [params, setFilter] = useFilterParams();
  const [range, setRange] = useUrlDayRange();
  const actorRaw = params.get('actorId') ?? undefined;
  const actorId = actorRaw && UUID.test(actorRaw) ? actorRaw : undefined;
  const filter = {
    actorId,
    action: params.get('action') ?? undefined,
    resourceType: params.get('resourceType') ?? undefined,
    resourceId: params.get('resourceId') ?? undefined,
    ...isoRange(range),
  };
  const q = useAuditLogs(filter);
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];

  const text = (key: string, placeholder: string, width = 200) => (
    <Input.Search
      key={params.get(key) ?? ''}
      allowClear
      placeholder={placeholder}
      aria-label={placeholder}
      style={{ width }}
      defaultValue={params.get(key) ?? undefined}
      onSearch={(v) => setFilter({ [key]: v.trim() || undefined })}
    />
  );

  const columns: ColumnsType<AdminAuditEntry> = [
    { title: '时间', dataIndex: 'createdAt', width: 170, render: fmtTime },
    {
      title: '操作者',
      dataIndex: 'actorEmail',
      render: (e: string | null, a) => e ?? <ShortId id={a.actorId} />,
    },
    { title: '动作', dataIndex: 'action', width: 200 },
    {
      title: '结果',
      key: 'result',
      width: 100,
      render: (_, a) => {
        const r = resultOf(a.metadata);
        return r ? <Tag color={RESULT_COLORS[r]}>{r}</Tag> : '—';
      },
    },
    {
      title: '对象',
      key: 'resource',
      render: (_, a) => (
        <>
          {a.resourceType} <ShortId id={a.resourceId} />
        </>
      ),
    },
    { title: '请求 ID', dataIndex: 'requestId', width: 110, render: (id) => <ShortId id={id} /> },
  ];

  return (
    <Flex vertical gap={16}>
      <SectionTitle title="审计" desc="审计记录只读，不能修改或删除。" />
      <Card className="glass">
        <Flex gap={12} wrap style={{ marginBottom: 16 }}>
          <IdSearch
            value={actorId}
            placeholder="操作者 ID"
            onChange={(v) => setFilter({ actorId: v })}
          />
          {text('action', '动作，如 credits.adjust')}
          {text('resourceType', '对象类型')}
          {text('resourceId', '对象 ID', 300)}
          <DatePicker.RangePicker aria-label="日期范围" value={range} onChange={setRange} />
        </Flex>
        {q.error ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <>
            <Table<AdminAuditEntry>
              rowKey="id"
              columns={columns}
              dataSource={items}
              loading={q.isLoading}
              pagination={false}
              locale={{ emptyText: <Empty description="没有符合条件的记录" /> }}
              scroll={{ x: 900 }}
              data-testid="admin-audit-table"
              expandable={{
                expandedRowRender: (a) => (
                  <Typography.Text code style={{ whiteSpace: 'pre-wrap', display: 'block' }}>
                    {JSON.stringify(a.metadata, null, 2)}
                  </Typography.Text>
                ),
              }}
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
