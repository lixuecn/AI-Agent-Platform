import {
  Alert,
  App,
  Button,
  Card,
  Flex,
  Form,
  Input,
  InputNumber,
  Statistic,
  Table,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useState } from 'react';
import {
  type AdminReconcileDiff,
  type CreditLedgerEntry,
  type CreditLedgerType,
  type DeveloperRewardEntry,
  REWARD_LEDGER_TYPE_LABELS,
  type RewardLedgerType,
} from '@agent-studio/contracts';
import { Empty, ErrorState } from '../../components/state';
import {
  useAdjustCredits,
  useAdminLedger,
  useAdminRewardLedger,
  useCreditReconcile,
  useReverseCredits,
} from '../../features/admin/api';
import {
  CREDIT_LEDGER_TYPE_LABELS,
  formatCredits,
  formatDelta,
  LEDGER_TYPE_COLORS,
} from '../../features/credits/labels';
import {
  fmtTime,
  IdSearch,
  ReasonModal,
  SectionTitle,
  ShortId,
  useDialog,
  useFilterParams,
  UUID_RE as UUID,
} from './shared';

/** 03 仓储：只能冲正注册赠送与管理员调整 */
const REVERSIBLE: readonly CreditLedgerType[] = ['GRANT_SIGNUP', 'ADMIN_ADJUST'];
const PAGE_SIZE = 20;

const newBusinessKey = () =>
  `admin-adjust-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`}`;

interface AdjustForm {
  userId: string;
  delta: number;
  businessKey: string;
}

function UserLedger({ userId, setUserId }: { userId?: string; setUserId: (v?: string) => void }) {
  const { message } = App.useApp();
  const [page, setPage] = useState(1);
  const q = useAdminLedger(userId, page, PAGE_SIZE);
  const adjust = useAdjustCredits();
  const reverse = useReverseCredits();
  // 每次打开生成一次业务键：同一弹窗内失败重试复用（幂等），新的调整换新键（CR 第二批 A-02）
  const adjustDialog = useDialog<{ businessKey: string }>();
  // 冲正以打开时的流水与所属用户为准（CR 第二批 S-02）
  const reverseDialog = useDialog<{ entry: CreditLedgerEntry; userId: string }>();
  // 占位数据（翻页时显示的上一页）或重新获取期间不允许冲正
  const rowsSettled = !q.isPlaceholderData && !q.isFetching;

  const columns: ColumnsType<CreditLedgerEntry> = [
    { title: '时间', dataIndex: 'createdAt', width: 170, render: fmtTime },
    {
      title: '类型',
      dataIndex: 'type',
      width: 110,
      render: (t: CreditLedgerType) => (
        <Tag color={LEDGER_TYPE_COLORS[t]}>{CREDIT_LEDGER_TYPE_LABELS[t]}</Tag>
      ),
    },
    {
      title: '可用变动',
      dataIndex: 'deltaAvailable',
      width: 100,
      align: 'right',
      render: formatDelta,
    },
    { title: '冻结变动', dataIndex: 'deltaHeld', width: 100, align: 'right', render: formatDelta },
    { title: '说明', dataIndex: 'reason', render: (v) => v ?? '—' },
    { title: '流水 ID', dataIndex: 'id', width: 100, render: (id: string) => <ShortId id={id} /> },
    {
      title: '操作',
      key: 'op',
      width: 70,
      render: (_, e) =>
        REVERSIBLE.includes(e.type) && userId ? (
          <Button
            size="small"
            type="link"
            danger
            disabled={!rowsSettled}
            onClick={() => reverseDialog.open({ entry: e, userId })}
          >
            冲正
          </Button>
        ) : null,
    },
  ];

  return (
    <Flex vertical gap={16}>
      <Flex gap={12} wrap justify="space-between">
        <IdSearch
          value={userId}
          placeholder="用户 ID"
          width={380}
          enterButton="查询"
          onChange={(v) => {
            setPage(1);
            setUserId(v);
          }}
        />
        <Button type="primary" onClick={() => adjustDialog.open({ businessKey: newBusinessKey() })}>
          调整积分
        </Button>
      </Flex>
      {!userId ? (
        <Empty description="输入用户 ID 查看积分流水（可从用户详情跳转）" />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <Table<CreditLedgerEntry>
          rowKey="id"
          columns={columns}
          dataSource={q.data?.items}
          loading={q.isFetching}
          locale={{ emptyText: <Empty description="没有流水" /> }}
          pagination={{
            current: page,
            pageSize: PAGE_SIZE,
            total: q.data?.total,
            showSizeChanger: false,
            onChange: setPage,
          }}
          scroll={{ x: 860 }}
          data-testid="admin-ledger-table"
        />
      )}
      <ReasonModal<AdjustForm>
        open={!!adjustDialog.target}
        title="调整积分"
        okText="调整"
        initialValues={{ userId, businessKey: adjustDialog.target?.businessKey }}
        description={
          <Alert
            type="info"
            showIcon
            title="业务键用于防止重复提交：同一业务键只生效一次，重复提交返回已有结果。"
          />
        }
        onClose={adjustDialog.close}
        onSubmit={async (v) => {
          const r = await adjust.mutateAsync({
            userId: v.userId.trim(),
            delta: v.delta,
            businessKey: v.businessKey.trim(),
            reason: v.reason,
          });
          void message.success(
            r.replayed
              ? `该业务键已调整过（${formatDelta(r.deltaAvailable)}），未重复执行`
              : `已调整 ${formatDelta(r.deltaAvailable)}`,
          );
          if (r.userId !== userId) setUserId(r.userId);
        }}
      >
        <Form.Item
          name="userId"
          label="用户 ID"
          rules={[{ required: true, pattern: UUID, message: '请填写正确的用户 ID' }]}
        >
          <Input />
        </Form.Item>
        <Form.Item
          name="delta"
          label="调整额（正数增加、负数扣减）"
          rules={[
            { required: true, message: '请填写调整额' },
            {
              validator: (_, v: number | null) =>
                v === 0 ? Promise.reject(new Error('调整额不能为 0')) : Promise.resolve(),
            },
          ]}
        >
          <InputNumber precision={0} style={{ width: '100%' }} aria-label="调整额" />
        </Form.Item>
        <Form.Item
          name="businessKey"
          label="业务键"
          rules={[
            {
              validator: (_, v: string | undefined) => {
                const len = (v ?? '').trim().length;
                return len >= 8 && len <= 100
                  ? Promise.resolve()
                  : Promise.reject(new Error('业务键 8–100 个字符'));
              },
            },
          ]}
        >
          <Input maxLength={100} />
        </Form.Item>
      </ReasonModal>
      <ReasonModal
        open={!!reverseDialog.target}
        title="冲正流水"
        okText="冲正"
        danger
        description={
          reverseDialog.target && (
            <Flex vertical gap={4} data-testid="reverse-target">
              <span>用户 ID：{reverseDialog.target.userId}</span>
              <span>流水 ID：{reverseDialog.target.entry.id}</span>
              <span>
                {CREDIT_LEDGER_TYPE_LABELS[reverseDialog.target.entry.type]}{' '}
                {formatDelta(reverseDialog.target.entry.deltaAvailable)}（
                {fmtTime(reverseDialog.target.entry.createdAt)}）。同一流水只能冲正一次。
              </span>
            </Flex>
          )
        }
        onClose={reverseDialog.close}
        onSubmit={async ({ reason }) => {
          const r = await reverse.mutateAsync({
            ledgerId: reverseDialog.target!.entry.id,
            reason,
          });
          void message.success(r.replayed ? '该流水已冲正过，未重复执行' : '已冲正');
        }}
      />
    </Flex>
  );
}

function RewardLedger({
  developerId,
  setDeveloperId,
}: {
  developerId?: string;
  setDeveloperId: (v?: string) => void;
}) {
  const [page, setPage] = useState(1);
  const q = useAdminRewardLedger(developerId, page, PAGE_SIZE);
  const columns: ColumnsType<DeveloperRewardEntry> = [
    { title: '时间', dataIndex: 'createdAt', width: 170, render: fmtTime },
    {
      title: '类型',
      dataIndex: 'type',
      width: 100,
      render: (t: RewardLedgerType) => REWARD_LEDGER_TYPE_LABELS[t],
    },
    { title: '积分', dataIndex: 'points', width: 90, align: 'right', render: formatDelta },
    {
      title: '服务',
      dataIndex: 'agentName',
      render: (n: string | null, e) => (n ? `${n}${e.version ? ` · v${e.version}` : ''}` : '—'),
    },
    { title: '任务', dataIndex: 'jobId', width: 100, render: (id) => <ShortId id={id} /> },
    { title: '冲正原因', dataIndex: 'reasonCode', render: (v) => v ?? '—' },
  ];
  return (
    <Flex vertical gap={16}>
      <IdSearch
        value={developerId}
        placeholder="开发者用户 ID"
        width={380}
        enterButton="查询"
        onChange={(v) => {
          setPage(1);
          setDeveloperId(v);
        }}
      />
      {!developerId ? (
        <Empty description="输入开发者的用户 ID 查看奖励流水" />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <>
          {q.data && (
            <Flex gap={32}>
              <Statistic title="奖励余额" value={formatCredits(q.data.balance)} />
              <Statistic title="累计发放" value={formatCredits(q.data.totalGranted)} />
            </Flex>
          )}
          <Table<DeveloperRewardEntry>
            rowKey="id"
            columns={columns}
            dataSource={q.data?.items}
            loading={q.isFetching}
            locale={{ emptyText: <Empty description="没有奖励流水" /> }}
            pagination={{
              current: page,
              pageSize: PAGE_SIZE,
              total: q.data?.total,
              showSizeChanger: false,
              onChange: setPage,
            }}
            scroll={{ x: 760 }}
            data-testid="admin-reward-table"
          />
        </>
      )}
    </Flex>
  );
}

const SOURCE_LABELS: Record<AdminReconcileDiff['source'], string> = {
  credits: '积分账户',
  rewards: '奖励账户',
  settlement: '结算与奖励',
};

function ReconcileDiffs() {
  const [run, setRun] = useState(false);
  const q = useCreditReconcile(run);
  return (
    <Flex vertical gap={16}>
      <Flex gap={12} align="center">
        <Button
          type="primary"
          loading={q.isFetching}
          onClick={() => (run ? void q.refetch() : setRun(true))}
        >
          {run ? '重新对账' : '开始对账'}
        </Button>
        <Typography.Text type="secondary">
          核对积分账户与流水、奖励账户与流水、结算与奖励发放是否一致。
        </Typography.Text>
      </Flex>
      {q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        q.data && (
          <Table<AdminReconcileDiff>
            rowKey={(d) => `${d.source}:${d.kind}:${d.subjectId}`}
            dataSource={q.data}
            pagination={{ pageSize: 50, hideOnSinglePage: true }}
            locale={{ emptyText: <Empty description="没有发现差异" /> }}
            data-testid="admin-reconcile-table"
            columns={[
              {
                title: '来源',
                dataIndex: 'source',
                width: 110,
                render: (s: AdminReconcileDiff['source']) => SOURCE_LABELS[s],
              },
              { title: '类别', dataIndex: 'kind', width: 180 },
              {
                title: '对象',
                dataIndex: 'subjectId',
                width: 110,
                render: (id) => <ShortId id={id} />,
              },
              {
                title: '详情',
                dataIndex: 'detail',
                render: (d: Record<string, unknown>) => (
                  <Typography.Text code style={{ whiteSpace: 'pre-wrap' }}>
                    {JSON.stringify(d)}
                  </Typography.Text>
                ),
              },
            ]}
          />
        )
      )}
    </Flex>
  );
}

/** 积分（18 REQ-005，ADMIN）：用户流水、调整、冲正、开发者奖励流水与对账差异。 */
export function AdminCredits() {
  const [params, setFilter] = useFilterParams();
  const userId = params.get('userId') ?? undefined;
  const developerId = params.get('developerId') ?? undefined;
  const tab = params.get('tab') ?? 'ledger';
  return (
    <Flex vertical gap={16}>
      <SectionTitle title="积分" desc="所有调整与冲正都生成新流水，原流水不变。" />
      <Card className="glass">
        <Tabs
          activeKey={tab}
          onChange={(k) => setFilter({ tab: k === 'ledger' ? undefined : k })}
          items={[
            {
              key: 'ledger',
              label: '用户流水',
              children: (
                <UserLedger
                  userId={userId && UUID.test(userId) ? userId : undefined}
                  setUserId={(v) => setFilter({ userId: v })}
                />
              ),
            },
            {
              key: 'rewards',
              label: '开发者奖励',
              children: (
                <RewardLedger
                  developerId={developerId && UUID.test(developerId) ? developerId : undefined}
                  setDeveloperId={(v) => setFilter({ developerId: v })}
                />
              ),
            },
            { key: 'reconcile', label: '对账差异', children: <ReconcileDiffs /> },
          ]}
        />
      </Card>
    </Flex>
  );
}
