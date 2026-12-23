import { InfoCircleOutlined } from '@ant-design/icons';
import {
  Card,
  Col,
  DatePicker,
  Flex,
  List,
  Row,
  Statistic,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import dayjs from 'dayjs';
import { createContext, type ReactNode, useContext } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AGENT_HEALTH_LABELS,
  AGENT_HEALTH_STATUSES,
  AGENT_STATUS_LABELS,
  AGENT_STATUSES,
  type AdminStats,
  CONSUMER_JOB_BUCKET_LABELS,
  CONSUMER_JOB_BUCKETS,
  type ConsumerJobBucket,
  type ConsumerStats,
  DASHBOARD_DEFAULT_RANGE_DAYS,
  DASHBOARD_VIEW_LABELS,
  type DashboardView,
  type DeveloperStats,
  dashboardViewsFor,
  defaultDashboardView,
  MIN_TRUSTED_SAMPLES,
  type QueueBacklog,
} from '@agent-studio/contracts';
import { ErrorState, Loading } from '../../components/state';
import { useSession } from '../../features/auth/session';
import { useDashboardStats } from '../../features/dashboard/api';
import {
  type DayRange,
  fmtDay,
  isoRange,
  lastDays,
  linkQuery,
  parseDayRange,
  withDayRange,
} from '../../lib/day-range';
import { usePageTitle } from '../../lib/use-page-title';

const NO_DATA = '暂无数据';

/**
 * 卡片能否跳转：切换日期范围时页面先保留上一份数字，此时卡片数字与新范围的明细不对应，
 * 禁止跳转直到新数据到达（CR G1）。
 */
const LinksEnabled = createContext(true);

/** 统计卡片：有链接时整张卡片可点，跳转到同样条件的明细 */
function StatCard({
  title,
  value,
  to,
  hint,
  testId,
  suffix,
}: {
  title: ReactNode;
  value: number | string | null;
  to?: string;
  hint?: string;
  testId: string;
  suffix?: string;
}) {
  const href = useContext(LinksEnabled) ? to : undefined;
  const body = (
    <Card className="glass" hoverable={!!href} size="small" data-testid={testId}>
      <Statistic
        title={
          hint ? (
            <span>
              {title}{' '}
              <Tooltip title={hint}>
                <InfoCircleOutlined aria-label={`${String(title)}口径说明`} />
              </Tooltip>
            </span>
          ) : (
            title
          )
        }
        value={value ?? NO_DATA}
        suffix={value === null ? undefined : suffix}
        styles={{ content: { fontSize: value === null ? 18 : 28, fontWeight: 650 } }}
      />
    </Card>
  );
  return href ? (
    <Link to={href} aria-label={`${String(title)}明细`}>
      {body}
    </Link>
  ) : (
    body
  );
}

const grid = { xs: 12, sm: 8, md: 6 } as const;

function jobLink(b: ConsumerJobBucket, range: DayRange) {
  return `/jobs${linkQuery(
    range,
    b === 'WAITING_EXTERNAL' ? { status: 'RUNNING', runStatus: 'WAITING_EXTERNAL' } : { status: b },
  )}`;
}

function ConsumerPanel({ s, range }: { s: ConsumerStats; range: DayRange }) {
  return (
    <Flex vertical gap={20}>
      <Card className="glass" title={`范围内任务 · 共 ${s.jobs.total} 个`}>
        {s.jobs.total === 0 && (
          <Typography.Paragraph type="secondary" data-testid="jobs-empty">
            所选范围{NO_DATA}
          </Typography.Paragraph>
        )}
        <Row gutter={[12, 12]}>
          {CONSUMER_JOB_BUCKETS.map((b) => (
            <Col key={b} {...grid}>
              <StatCard
                title={CONSUMER_JOB_BUCKET_LABELS[b]}
                value={s.jobs.byBucket[b]}
                to={jobLink(b, range)}
                testId={`card-job-${b}`}
                hint={
                  b === 'WAITING_EXTERNAL' ? '执行中且当前执行在等待服务方的异步结果' : undefined
                }
              />
            </Col>
          ))}
        </Row>
      </Card>
      <Row gutter={[12, 12]}>
        <Col {...grid}>
          <StatCard
            title="待验收"
            value={s.pendingReview}
            to="/jobs?status=REVIEWING"
            hint="当前全部待验收任务，不受日期范围限制"
            testId="card-pending-review"
          />
        </Col>
        <Col {...grid}>
          <StatCard
            title="可用积分"
            value={s.credits.available}
            to="/account/credits"
            testId="card-available"
          />
        </Col>
        <Col {...grid}>
          <StatCard
            title="冻结中"
            value={s.credits.held}
            to="/account/credits"
            testId="card-held"
          />
        </Col>
        <Col {...grid}>
          <StatCard
            title="范围内结算消费"
            value={s.credits.settled}
            to={`/account/credits${linkQuery(range, { type: 'SETTLE' })}`}
            hint="范围内验收结算从冻结中扣除的积分（服务费 + 平台费）"
            testId="card-settled"
          />
        </Col>
      </Row>
      <Card className="glass" title="最近成果" size="small">
        <List
          dataSource={s.recentArtifacts}
          locale={{ emptyText: NO_DATA }}
          data-testid="recent-artifacts"
          renderItem={(a) => (
            <List.Item>
              <Flex justify="space-between" style={{ width: '100%' }} gap={12} wrap>
                <span>
                  <Tag>{a.type}</Tag>
                  {a.name}
                </span>
                <span>
                  <Link to={`/jobs/${a.jobId}`}>{a.jobTitle}</Link>
                  <Typography.Text type="secondary" style={{ marginLeft: 12 }}>
                    {dayjs(a.createdAt).format('YYYY-MM-DD HH:mm')}
                  </Typography.Text>
                </span>
              </Flex>
            </List.Item>
          )}
        />
      </Card>
    </Flex>
  );
}

const SUCCESS_HINT = `成功 ÷（成功 + 失败 + 超时），用户取消与结果不明不计入；样本少于 ${MIN_TRUSTED_SAMPLES} 次显示“${NO_DATA}”（与服务监控、市场一致）`;

function DeveloperPanel({ s, range }: { s: DeveloperStats; range: DayRange }) {
  const inv = s.invocations;
  const trusted = inv.successRate.trusted && inv.successRate.value !== null;
  const invLink = `/developer/invocations${linkQuery(range)}`;
  return (
    <Flex vertical gap={20}>
      <Row gutter={[12, 12]}>
        <Col {...grid}>
          <StatCard title="范围内调用" value={inv.total} to={invLink} testId="card-invocations" />
        </Col>
        <Col {...grid}>
          <StatCard
            title="成功率"
            value={trusted ? Math.round(inv.successRate.value! * 1000) / 10 : null}
            suffix="%"
            to={invLink}
            hint={SUCCESS_HINT}
            testId="card-success-rate"
          />
        </Col>
        <Col {...grid}>
          <StatCard
            title="耗时中位数"
            value={inv.p50Ms}
            suffix="ms"
            hint="成功调用从派发到结束的耗时中位数；成功率样本不足时不显示"
            testId="card-p50"
          />
        </Col>
        <Col {...grid}>
          <StatCard
            title="范围内奖励发放"
            value={s.rewards.granted}
            to={`/developer/rewards${linkQuery(range)}`}
            testId="card-rewards-granted"
          />
        </Col>
        <Col {...grid}>
          <StatCard
            title="奖励余额"
            value={s.rewards.balance}
            to="/developer/rewards"
            testId="card-rewards-balance"
          />
        </Col>
      </Row>
      <Row gutter={[20, 20]}>
        <Col xs={24} md={12}>
          <Card
            className="glass"
            size="small"
            title={<Link to="/developer/agents">我的服务 · 共 {s.agents.total} 个</Link>}
          >
            <Flex gap={8} wrap data-testid="agents-by-status">
              {s.agents.total === 0
                ? NO_DATA
                : AGENT_STATUSES.filter((st) => s.agents.byStatus[st] > 0).map((st) => (
                    <Tag key={st}>
                      {AGENT_STATUS_LABELS[st]} {s.agents.byStatus[st]}
                    </Tag>
                  ))}
            </Flex>
          </Card>
        </Col>
        <Col xs={24} md={12}>
          <Card
            className="glass"
            size="small"
            title={`已发布服务健康 · 共 ${s.health.published} 个`}
          >
            <Flex gap={8} wrap data-testid="health-distribution">
              {s.health.published === 0
                ? NO_DATA
                : AGENT_HEALTH_STATUSES.map((h) => (
                    <Tag key={h}>
                      {AGENT_HEALTH_LABELS[h]} {s.health.byHealth[h]}
                    </Tag>
                  ))}
            </Flex>
          </Card>
        </Col>
      </Row>
    </Flex>
  );
}

/** 等待时长：秒 / 分钟 / 小时 / 天 */
function waitText(ms: number): string {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时 ${min % 60} 分钟`;
  return `${Math.floor(h / 24)} 天 ${h % 24} 小时`;
}

const queueColumns = [
  { title: '队列', dataIndex: 'name' },
  { title: '等待', dataIndex: 'waiting', width: 90, align: 'right' as const },
  { title: '延迟', dataIndex: 'delayed', width: 90, align: 'right' as const },
  {
    title: '最老等待时长',
    dataIndex: 'oldestWaitMs',
    width: 140,
    render: (ms: number | null, r: QueueBacklog) =>
      ms === null ? (
        '—'
      ) : (
        <Tooltip title={`开始等待：${dayjs(r.oldestWaitingAt).format('YYYY-MM-DD HH:mm:ss')}`}>
          {waitText(ms)}
        </Tooltip>
      ),
  },
];

function AdminPanel({ s, range }: { s: AdminStats; range: DayRange }) {
  const a = s.availability;
  // 明细在管理后台（18）：范围类数字带上同样的日期范围；可用率跳转健康总览；活动执行跨多个状态，没有对应的筛选，不跳转
  // 失败调用/结果不明按 10 平台结果口径筛选，与卡片计数一致（CR 第二批 I-01）
  const unknownLink = `/admin/unknown${linkQuery(range, { outcome: 'unknown' })}`;
  return (
    <Flex vertical gap={20}>
      <Row gutter={[12, 12]}>
        <Col {...grid}>
          <StatCard
            title="活动执行"
            value={s.activeRuns}
            hint="未结束且平台仍在推进的执行（不含结果待核对）"
            testId="card-active-runs"
          />
        </Col>
        <Col {...grid}>
          <StatCard
            title="服务可用率"
            value={a.value === null ? null : Math.round(a.value * 1000) / 10}
            suffix="%"
            hint={`已发布服务中健康的占比（${a.healthy} / ${a.published}）`}
            to="/admin/health"
            testId="card-availability"
          />
        </Col>
        <Col {...grid}>
          <StatCard
            title="范围内失败调用"
            value={s.outcomes.failed}
            hint="确定失败（含超时），10 调用口径"
            to={`/admin/unknown${linkQuery(range, { outcome: 'failed' })}`}
            testId="card-failed"
          />
        </Col>
        <Col {...grid}>
          <StatCard
            title="范围内结果不明"
            value={s.outcomes.unknown}
            to={unknownLink}
            testId="card-unknown"
          />
        </Col>
        <Col {...grid}>
          <StatCard
            title="积分一致性告警"
            value={s.reconcileAlerts}
            hint="范围内新增的结算与奖励对账差异"
            to={`/admin/alerts?${new URLSearchParams({
              kind: 'RECONCILE_DIFF',
              includeAcked: 'true',
              since: fmtDay(range[0]),
              until: fmtDay(range[1]),
            }).toString()}`}
            testId="card-alerts"
          />
        </Col>
      </Row>
      <Card className="glass" size="small" title="队列积压">
        {s.queues === null ? (
          <Typography.Text type="secondary" data-testid="queues-unavailable">
            队列暂不可用，稍后刷新
          </Typography.Text>
        ) : (
          <Table<QueueBacklog>
            rowKey="name"
            size="small"
            pagination={false}
            columns={queueColumns}
            dataSource={s.queues}
          />
        )}
      </Card>
    </Flex>
  );
}

/**
 * 工作台（17 REQ-004，/dashboard）：按角色显示可用视图（多角色可切换），视图与日期范围同步网址；
 * 卡片跳转到同样条件的明细页。管理员卡片的明细在管理后台（18）。
 */
export function Dashboard() {
  usePageTitle('工作台');
  const { user } = useSession();
  const [params, setParams] = useSearchParams();
  const views = dashboardViewsFor(user?.roles);
  const raw = params.get('view') as DashboardView | null;
  const view = raw && views.includes(raw) ? raw : defaultDashboardView(user?.roles);
  const range = parseDayRange(params) ?? lastDays(DASHBOARD_DEFAULT_RANGE_DAYS);
  const { from, to } = isoRange(range) as { from: string; to: string };
  const q = useDashboardStats(view, from, to);
  const data = q.data?.view === view ? q.data : undefined;

  const setView = (v: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('view', v);
        return next;
      },
      { replace: true },
    );

  return (
    <Flex vertical gap={20}>
      <Flex justify="space-between" align="center" wrap gap={12}>
        <Typography.Title level={3} style={{ margin: 0 }}>
          工作台
        </Typography.Title>
        <DatePicker.RangePicker
          aria-label="统计日期范围"
          allowClear={false}
          value={range}
          onChange={(v) => setParams((prev) => withDayRange(prev, v), { replace: true })}
        />
      </Flex>
      {views.length > 1 && (
        <Tabs
          activeKey={view}
          onChange={setView}
          items={views.map((v) => ({ key: v, label: DASHBOARD_VIEW_LABELS[v] }))}
        />
      )}
      {q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !data ? (
        <Loading />
      ) : (
        <LinksEnabled.Provider value={!q.isPlaceholderData}>
          <div
            style={{ opacity: q.isPlaceholderData ? 0.6 : 1 }}
            aria-busy={q.isPlaceholderData}
            data-testid={`dashboard-${view}`}
          >
            {data.view === 'consumer' && <ConsumerPanel s={data} range={range} />}
            {data.view === 'developer' && <DeveloperPanel s={data} range={range} />}
            {data.view === 'admin' && <AdminPanel s={data} range={range} />}
          </div>
        </LinksEnabled.Provider>
      )}
    </Flex>
  );
}
