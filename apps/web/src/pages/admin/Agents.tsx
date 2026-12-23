import {
  Alert,
  Button,
  Card,
  Descriptions,
  Drawer,
  Flex,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { hasAdminPermission } from '@agent-studio/contracts';
import { Empty, ErrorState, Loading } from '../../components/state';
import {
  type AdminAgentDetail,
  type ReviewQueueItem,
  useAdminAgent,
  useReviewAgent,
  useReviewQueue,
  useSetAgentDisabled,
} from '../../features/admin/api';
import { useSession } from '../../features/auth/session';
import { AgentStatusTag, DraftStatusTag, HealthTag } from '../../features/registry/labels';
import {
  DetailError,
  fmtTime,
  IdSearch,
  ReasonModal,
  SectionTitle,
  ShortId,
  useDialog,
  useFilterParams,
  UUID_RE,
} from './shared';

type Action = 'approve' | 'reject' | 'disable' | 'enable';
const ACTION_TITLES: Record<Action, string> = {
  approve: '通过发布审核',
  reject: '驳回发布审核',
  disable: '禁用服务',
  enable: '解除禁用',
};
const OWNERSHIP_LABELS = {
  VERIFIED: { text: '已验证', color: 'green' },
  EXPIRED: { text: '已过期', color: 'orange' },
  NONE: { text: '未验证', color: 'red' },
} as const;

/** 弹窗打开时审核员看到的版本（CR 第二批 S-01）：提交只用这份快照，详情在此期间变化则拒绝确认 */
interface Snapshot {
  action: Action;
  draftRevision: number;
  reviewRound: number;
}

const hostOf = (url: unknown) => {
  if (typeof url !== 'string') return '—';
  try {
    return new URL(url).host;
  } catch {
    return '—';
  }
};

/** 只读 JSON（React 文本节点渲染，已转义） */
function JsonBlock({ value }: { value: unknown }) {
  return (
    <Typography.Text
      code
      style={{ whiteSpace: 'pre-wrap', display: 'block', maxHeight: 240, overflow: 'auto' }}
    >
      {value === undefined ? '—' : JSON.stringify(value, null, 2)}
    </Typography.Text>
  );
}

function ReviewMaterials({ a }: { a: AdminAgentDetail }) {
  const own = OWNERSHIP_LABELS[a.ownership.state];
  return (
    <Flex vertical gap={16}>
      <Descriptions column={1} size="small" bordered title="开发者与归属">
        <Descriptions.Item label="开发者">
          {a.developer.displayName ?? '—'} <ShortId id={a.developer.id} />
          {a.developer.status && a.developer.status !== 'APPROVED' && (
            <Tag color="red" style={{ marginLeft: 8 }}>
              开发者身份：{a.developer.status}
            </Tag>
          )}
        </Descriptions.Item>
        <Descriptions.Item label="服务主机">{a.ownership.host ?? '—'}</Descriptions.Item>
        <Descriptions.Item label="归属验证">
          <Tag color={own.color} data-testid="ownership-state">
            {own.text}
          </Tag>
        </Descriptions.Item>
        <Descriptions.Item label="健康检查主机">{hostOf(a.draft.healthUrl)}</Descriptions.Item>
      </Descriptions>
      <Descriptions column={1} size="small" bordered title="服务信息">
        <Descriptions.Item label="ID">
          <ShortId id={a.id} />
        </Descriptions.Item>
        <Descriptions.Item label="描述">{a.draft.description ?? '—'}</Descriptions.Item>
        <Descriptions.Item label="分类">{a.draft.category ?? '—'}</Descriptions.Item>
        <Descriptions.Item label="能力">
          <Space wrap data-testid="review-capabilities">
            {(a.draft.capabilityIds ?? []).map((c) => (
              <Tag key={c}>{c}</Tag>
            ))}
          </Space>
        </Descriptions.Item>
        <Descriptions.Item label="协议 / 模式">
          {a.draft.protocolVersion ?? '—'} · {a.draft.executionMode ?? '—'}
        </Descriptions.Item>
        <Descriptions.Item label="报价">
          {a.draft.priceMode === 'free' ? '免费' : `${a.draft.priceCredits ?? '—'} 积分`}
        </Descriptions.Item>
        <Descriptions.Item label="数据声明">
          {a.draft.dataPolicy ?? '—'}
          {a.draft.dataPolicyNote ? `（${a.draft.dataPolicyNote}）` : ''}
        </Descriptions.Item>
        <Descriptions.Item label="草稿版本 / 审核轮次">
          {a.draftRevision} / {a.reviewRound}
        </Descriptions.Item>
        <Descriptions.Item label="当前发布版本">
          {a.currentVersion ? `v${a.currentVersion}` : '—'}
        </Descriptions.Item>
        <Descriptions.Item label="上次审核意见">{a.reviewNote ?? '—'}</Descriptions.Item>
      </Descriptions>
      <Card size="small" title="输入 Schema">
        <div data-testid="review-input-schema">
          <JsonBlock value={a.draft.inputSchema} />
        </div>
      </Card>
      <Card size="small" title="输出 Schema">
        <JsonBlock value={a.draft.outputSchema} />
      </Card>
    </Flex>
  );
}

function AgentDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const { user } = useSession();
  const canRisk = hasAdminPermission(user?.roles ?? [], 'riskControl');
  const q = useAdminAgent(id);
  const review = useReviewAgent();
  const setDisabled = useSetAgentDisabled();
  const dialog = useDialog<Snapshot>();
  // 加载失败时不显示旧数据；重新获取期间（可能是旧缓存）不允许审核操作
  const a = q.error ? undefined : q.data;
  const ready = !!a && !q.isFetching;
  const inReview = a?.draftStatus === 'IN_REVIEW' && a.status !== 'DISABLED';
  const open = (action: Action) =>
    a && dialog.open({ action, draftRevision: a.draftRevision, reviewRound: a.reviewRound });
  const snap = dialog.target;
  const isReview = snap?.action === 'approve' || snap?.action === 'reject';
  const changed =
    !!snap && !!a && (a.draftRevision !== snap.draftRevision || a.reviewRound !== snap.reviewRound);
  // 详情出错时关闭已打开的操作弹窗（CR 第二批 R2-I02）
  if (q.error && snap) dialog.close();
  // 弹窗打开期间详情变为不可用、对象已变化或状态不再适用时，不允许确认
  const blocked = !snap
    ? null
    : !a
      ? '服务详情不可用，请关闭后重新查看'
      : isReview && changed
        ? '服务在你查看后已更新，请关闭后重新查看再审核'
        : (
              isReview
                ? !inReview
                : snap.action === 'enable'
                  ? a.status !== 'DISABLED'
                  : a.status === 'DISABLED'
            )
          ? '服务状态已变化，此操作不再适用，请关闭后重新查看'
          : null;

  return (
    <Drawer
      open
      title={a ? `Agent 审核：${a.name}` : 'Agent 审核'}
      size={680}
      onClose={onClose}
      extra={
        a && (
          <Space>
            {inReview && (
              <>
                <Button type="primary" disabled={!ready} onClick={() => open('approve')}>
                  通过
                </Button>
                <Button danger disabled={!ready} onClick={() => open('reject')}>
                  驳回
                </Button>
              </>
            )}
            {canRisk &&
              (a.status === 'DISABLED' ? (
                <Button disabled={!ready} onClick={() => open('enable')}>
                  解除禁用
                </Button>
              ) : (
                <Button danger disabled={!ready} onClick={() => open('disable')}>
                  禁用
                </Button>
              ))}
          </Space>
        )
      }
    >
      {q.error ? (
        <DetailError error={q.error} onRetry={() => void q.refetch()} />
      ) : !a ? (
        <Loading />
      ) : (
        <Flex vertical gap={16} data-testid="admin-agent-detail">
          <Space wrap>
            <AgentStatusTag status={a.status} />
            <DraftStatusTag status={a.draftStatus} />
            <HealthTag health={a.health} />
          </Space>
          {a.otherOwnershipClaims > 0 && (
            <Alert
              type="warning"
              showIcon
              title={`同一主机另有 ${a.otherOwnershipClaims} 位开发者在有效期内完成归属验证`}
            />
          )}
          {a.disabledReason && (
            <Alert type="error" showIcon title={`禁用理由：${a.disabledReason}`} />
          )}
          <Card size="small" title="与当前发布版本的差异">
            {a.reviewDiff.baseVersion === null ? (
              <Typography.Text>首次发布，无对比版本</Typography.Text>
            ) : (a.reviewDiff.changedFields ?? []).length === 0 ? (
              <Typography.Text>与 v{a.reviewDiff.baseVersion} 相比没有字段变化</Typography.Text>
            ) : (
              <Flex vertical gap={8}>
                <Typography.Text>相比 v{a.reviewDiff.baseVersion} 变化的字段：</Typography.Text>
                <Space wrap data-testid="review-diff">
                  {a.reviewDiff.changedFields!.map((f) => (
                    <Tag key={f} color="orange">
                      {f}
                    </Tag>
                  ))}
                </Space>
              </Flex>
            )}
          </Card>
          <Card size="small" title="最近一次接口测试">
            {a.latestTest ? (
              <Space wrap data-testid="latest-test">
                <Tag color={a.latestTest.passed ? 'green' : 'red'}>
                  {a.latestTest.passed ? '通过' : '未通过'}
                </Tag>
                <span>{fmtTime(a.latestTest.at)}</span>
                <span>草稿版本 {a.latestTest.draftRevision}</span>
                {!a.latestTest.current && <Tag color="orange">不是当前草稿或凭据已更换</Tag>}
              </Space>
            ) : (
              <Typography.Text type="secondary">没有测试记录</Typography.Text>
            )}
          </Card>
          {a.publishBlockers.length > 0 && (
            <Alert
              type="warning"
              showIcon
              title="未满足的发布前置条件"
              description={
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {a.publishBlockers.map((b) => (
                    <li key={b.code}>{b.message}</li>
                  ))}
                </ul>
              }
            />
          )}
          <ReviewMaterials a={a} />
        </Flex>
      )}
      <ReasonModal
        open={!!snap}
        title={snap ? ACTION_TITLES[snap.action] : ''}
        okText={snap?.action === 'approve' ? '通过' : '确认'}
        danger={snap?.action === 'reject' || snap?.action === 'disable'}
        reasonLabel={isReview ? '审核意见' : '理由'}
        description={
          snap &&
          a && (
            <span>
              {isReview
                ? `${a.name} · 草稿版本 ${snap.draftRevision} · 第 ${snap.reviewRound} 轮`
                : a.name}
            </span>
          )
        }
        blocked={blocked}
        waiting={q.isFetching}
        onClose={dialog.close}
        onSubmit={({ reason }) => {
          const s = snap!;
          if (s.action === 'approve' || s.action === 'reject') {
            return review.mutateAsync({
              id,
              decision: s.action,
              draftRevision: s.draftRevision,
              reviewRound: s.reviewRound,
              note: reason,
            });
          }
          return setDisabled.mutateAsync({ id, action: s.action, reason });
        }}
      />
    </Drawer>
  );
}

/**
 * Agent 审核（18 REQ-003，ADMIN、REVIEWER）：待审核队列、详情（开发者、归属、能力、Schema、差异与最近测试）、
 * 通过与驳回；禁用与解除禁用仅 ADMIN（可按 ID 打开任意服务）。
 */
export function AdminAgents() {
  const [params, setFilter] = useFilterParams();
  const raw = params.get('id');
  const openId = raw && UUID_RE.test(raw) ? raw : undefined;
  const q = useReviewQueue();
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];

  const columns: ColumnsType<ReviewQueueItem> = [
    {
      title: '服务',
      dataIndex: 'name',
      render: (name: string, a) => (
        <Button type="link" style={{ padding: 0 }} onClick={() => setFilter({ id: a.id })}>
          {name}
        </Button>
      ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 110,
      render: (_, a) => <AgentStatusTag status={a.status} />,
    },
    {
      title: '当前版本',
      dataIndex: 'currentVersion',
      width: 90,
      render: (v: number | null) => (v ? `v${v}` : '首次发布'),
    },
    { title: '开发者', dataIndex: 'developerId', width: 110, render: (d) => <ShortId id={d} /> },
    { title: '轮次', dataIndex: 'reviewRound', width: 60, align: 'right' },
    { title: '提交时间', dataIndex: 'submittedAt', width: 170, render: fmtTime },
  ];

  return (
    <Flex vertical gap={16}>
      <SectionTitle title="Agent 审核" desc="按提交时间排序。审核意见对开发者可见。" />
      <Card className="glass">
        <Flex gap={12} wrap style={{ marginBottom: 16 }}>
          <IdSearch
            value={openId}
            placeholder="按 Agent ID 打开"
            width={360}
            enterButton="打开"
            onChange={(v) => setFilter({ id: v })}
          />
        </Flex>
        {q.error ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <>
            <Table<ReviewQueueItem>
              rowKey="id"
              columns={columns}
              dataSource={items}
              loading={q.isLoading}
              pagination={false}
              locale={{ emptyText: <Empty description="没有待审核的服务" /> }}
              data-testid="admin-agents-queue"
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
      {openId && (
        <AgentDetail key={openId} id={openId} onClose={() => setFilter({ id: undefined })} />
      )}
    </Flex>
  );
}
