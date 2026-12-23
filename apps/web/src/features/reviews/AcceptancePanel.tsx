import {
  Alert,
  Button,
  Card,
  Descriptions,
  Flex,
  Form,
  Input,
  Modal,
  Popconfirm,
  Table,
  Tag,
  Typography,
} from 'antd';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  type AcceptanceItemView,
  REVIEW_CASE_STATUS_LABELS,
  REVIEW_LIMITS,
  type ReviewCaseView,
} from '@agent-studio/contracts';
import { ErrorState, Loading } from '../../components/state';
import { ApiError } from '../../lib/api-client';
import { newIdempotencyKey } from '../jobs/api';
import { useAcceptance, useRedo, useRefresh, useReviewDecision, useSyncRefresh } from './api';

const ITEM_COLUMNS = [
  {
    title: '服务',
    key: 'agent',
    render: (_: unknown, i: AcceptanceItemView) => (
      <Flex vertical>
        <span>{i.agentName}</span>
        {i.label && <Typography.Text type="secondary">{i.label}</Typography.Text>}
      </Flex>
    ),
  },
  { title: '服务费', dataIndex: 'serviceCredits', width: 110, render: (n: number) => `${n} 积分` },
  {
    title: '交付',
    dataIndex: 'delivered',
    width: 100,
    render: (d: boolean) => (d ? <Tag color="success">已交付</Tag> : <Tag>未交付</Tag>),
  },
];

/** 打开确认框时的快照：确认框展示并提交这份数据，而不是之后刷新到的数据（CR R2-I02） */
interface Snapshot {
  runId: string;
  caseId: string | null;
  caseKind: string | null;
  settleCredits: number;
  releaseCredits: number;
  redoCredits: number;
  redoUsed: number;
  redoLimit: number;
}
const sameDelivery = (a: Snapshot, b: Snapshot) =>
  a.runId === b.runId &&
  a.caseId === b.caseId &&
  a.caseKind === b.caseKind &&
  a.redoCredits === b.redoCredits;
const CHANGED = '交付已变化，请重新确认';
const SYNC_RETRY_MS = 3_000;

function caseText(c: ReviewCaseView) {
  const kind =
    c.kind === 'OVERDUE' ? '超期未验收' : c.overLimit ? '拒绝（已超重做次数）' : '已拒绝';
  return `${kind} · ${REVIEW_CASE_STATUS_LABELS[c.status]}`;
}

/**
 * 验收面板（16 REQ-007）：通过（二次确认显示结算与释放金额）、拒绝（填写原因）、重做（确认冻结金额）；
 * 部分交付时列出已交付与未交付项；显示处理单与人工处理状态。每次操作一个幂等键，成功后清除。
 */
export function AcceptancePanel({
  jobId,
  reviewing,
  currentRunId,
}: {
  jobId: string;
  reviewing: boolean;
  /** 任务详情里的当前执行：首次加载时与验收数据核对（CR R2-I03） */
  currentRunId: string | null;
}) {
  const q = useAcceptance(jobId, reviewing);
  const refresh = useRefresh(jobId);
  const syncRefresh = useSyncRefresh(jobId);
  const decide = useReviewDecision(jobId);
  const redo = useRedo(jobId);
  const [acceptSnap, setAcceptSnap] = useState<Snapshot | null>(null);
  const [rejectSnap, setRejectSnap] = useState<Snapshot | null>(null);
  const [redoSnap, setRedoSnap] = useState<Snapshot | null>(null);
  const [staleError, setStaleError] = useState<string | null>(null);
  const [form] = Form.useForm<{ reason: string; expectation?: string }>();
  const acceptKey = useRef<string | null>(null);
  const rejectKey = useRef<string | null>(null);
  const redoKey = useRef<string | null>(null);
  // 待验收的执行或处理单状态在别处变化（重做、超期转人工、人工处理）：刷新任务详情，
  // 关闭基于旧数据的确认框并作废旧操作键（CR I-07）。处理单的 id、类型、状态与三项可操作标志都参与比较：
  // 同一 MANUAL 处理单从超期变为拒绝（CR R4-I02）也算变化
  const stamp = q.data
    ? [
        q.data.runId,
        q.data.canAccept,
        q.data.canReject,
        q.data.canRedo,
        q.data.case?.id ?? '',
        q.data.case?.kind ?? '',
        q.data.case?.status ?? '',
      ].join('|')
    : null;
  const lastStamp = useRef<string | null>(null);
  const closeAll = () => {
    setAcceptSnap(null);
    setRejectSnap(null);
    setRedoSnap(null);
    acceptKey.current = null;
    rejectKey.current = null;
    redoKey.current = null;
    form.resetFields();
  };
  useEffect(() => {
    if (stamp === null) return;
    if (lastStamp.current !== null && lastStamp.current !== stamp) {
      closeAll();
      refresh();
    }
    lastStamp.current = stamp;
  });

  // 与任务详情核对（CR R2-I03 / R3-I01 / R3-I02）：后端 canAccept 恰等于“任务待验收”，
  // 所以执行不同或待验收状态不同都说明两边有一方是旧数据（含首次加载时已被人工结算、退还）。
  // 不一致期间暂停全部操作、关闭确认框，并刷新两边（至少间隔 SYNC_RETRY_MS，避免请求风暴）。
  const synced =
    q.data === undefined || (q.data.runId === currentRunId && q.data.canAccept === reviewing);
  const lastSync = useRef(0);
  useEffect(() => {
    if (synced) return;
    closeAll();
    const wait = Math.max(0, lastSync.current + SYNC_RETRY_MS - Date.now());
    const t = setTimeout(() => {
      lastSync.current = Date.now();
      syncRefresh();
    }, wait);
    return () => clearTimeout(t);
  }, [synced, q.dataUpdatedAt, currentRunId, reviewing]);

  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const v = q.data!;
  if (!reviewing && !v.case && v.history.length === 0) return null;

  const current: Snapshot | null = v.runId
    ? {
        runId: v.runId,
        caseId: v.case?.id ?? null,
        caseKind: v.case?.kind ?? null,
        settleCredits: v.settleCredits,
        releaseCredits: v.releaseCredits,
        redoCredits: v.redoCredits,
        redoUsed: v.redoUsed,
        redoLimit: v.redoLimit,
      }
    : null;
  /** 提交前核对快照与最新数据：不一致不提交，关闭确认框并刷新 */
  /** 提交前核对：数据同步、快照仍是最新、该操作仍被允许（CR R4-I02） */
  const stillCurrent = (snap: Snapshot, allowed: boolean, close: () => void) => {
    if (
      synced &&
      allowed &&
      current &&
      sameDelivery(snap, current) &&
      snap.settleCredits === current.settleCredits
    )
      return true;
    close();
    setStaleError(CHANGED);
    refresh();
    return false;
  };
  const open = (set: (s: Snapshot | null) => void) => {
    setStaleError(null);
    set(current);
  };

  const accept = async (snap: Snapshot) => {
    if (!stillCurrent(snap, v.canAccept, () => setAcceptSnap(null))) return;
    acceptKey.current ??= newIdempotencyKey();
    await decide.mutateAsync({
      body: { decision: 'accept', runId: snap.runId, settleCredits: snap.settleCredits },
      key: acceptKey.current,
    });
    acceptKey.current = null;
    setAcceptSnap(null);
  };
  const reject = async (snap: Snapshot) => {
    const values = await form.validateFields();
    if (!stillCurrent(snap, v.canReject, () => setRejectSnap(null))) return;
    rejectKey.current ??= newIdempotencyKey();
    await decide.mutateAsync({
      body: {
        decision: 'reject',
        runId: snap.runId,
        reason: values.reason,
        expectation: values.expectation || undefined,
      },
      key: rejectKey.current,
    });
    rejectKey.current = null;
    setRejectSnap(null);
    form.resetFields();
  };
  const startRedo = async (snap: Snapshot) => {
    setRedoSnap(null);
    if (!stillCurrent(snap, v.canRedo, () => {})) return;
    redoKey.current ??= newIdempotencyKey();
    await redo.mutateAsync({
      runId: snap.runId,
      heldCredits: snap.redoCredits,
      key: redoKey.current,
    });
    redoKey.current = null;
  };
  const error = decide.error ?? redo.error;

  return (
    <Card className="glass" title="成果验收" data-testid="acceptance-panel">
      <Flex vertical gap={12}>
        {v.partial && (
          <Alert
            type="warning"
            showIcon
            message="部分交付"
            description="执行未全部完成，验收通过只按已交付的服务结算，未交付部分的冻结积分全部释放。"
          />
        )}
        {v.case && (
          <Alert
            type={v.case.status === 'MANUAL' ? 'warning' : 'info'}
            showIcon
            data-testid="review-case"
            message={caseText(v.case)}
            description={
              <Flex vertical gap={4}>
                {v.case.reason && <span>拒绝原因：{v.case.reason}</span>}
                {v.case.expectation && <span>期望结果：{v.case.expectation}</span>}
                {v.case.handlerNote && <span>平台处理意见：{v.case.handlerNote}</span>}
                {v.case.status === 'MANUAL' && (
                  <span>
                    平台将人工处理（重做、按交付结算或全额退还），处理前冻结积分保持不变。
                  </span>
                )}
              </Flex>
            }
          />
        )}
        {reviewing && (
          <Descriptions size="small" column={{ xs: 1, sm: 2 }}>
            <Descriptions.Item label="冻结">{v.heldCredits} 积分</Descriptions.Item>
            <Descriptions.Item label="通过后结算">
              {v.settleCredits} 积分（服务费 {v.serviceCredits} + 平台费 {v.platformFee}）
            </Descriptions.Item>
            <Descriptions.Item label="通过后释放">{v.releaseCredits} 积分</Descriptions.Item>
            <Descriptions.Item label="重做次数">
              {v.redoUsed} / {v.redoLimit}
            </Descriptions.Item>
          </Descriptions>
        )}
        {v.items.length > 0 && (
          <Table
            size="small"
            rowKey="nodeId"
            pagination={false}
            dataSource={v.items}
            columns={ITEM_COLUMNS}
          />
        )}
        {staleError ? (
          <Alert type="error" showIcon message={staleError} data-testid="stale-error" />
        ) : (
          error instanceof ApiError && <Alert type="error" showIcon message={error.message} />
        )}
        {!synced && (
          <Alert type="info" showIcon message="正在同步交付信息…" data-testid="syncing" />
        )}
        <Flex gap={8} wrap>
          {synced && v.canAccept && (
            <Button type="primary" onClick={() => open(setAcceptSnap)} data-testid="accept">
              验收通过
            </Button>
          )}
          {synced && v.canReject && (
            <Button danger onClick={() => open(setRejectSnap)} data-testid="reject">
              拒绝
            </Button>
          )}
          {synced && v.canRedo && current && (
            <Popconfirm
              open={redoSnap !== null}
              onOpenChange={(o) => (o ? open(setRedoSnap) : setRedoSnap(null))}
              title="重新执行？"
              description={
                redoSnap &&
                `将释放当前冻结，按原报价重新冻结 ${redoSnap.redoCredits} 积分，由原服务重新执行（第 ${redoSnap.redoUsed + 1} / ${redoSnap.redoLimit} 次）。`
              }
              okText="重做"
              cancelText="再想想"
              onConfirm={() => redoSnap && startRedo(redoSnap).catch(() => {})}
            >
              <Button loading={redo.isPending} data-testid="redo">
                重做
              </Button>
            </Popconfirm>
          )}
        </Flex>
        {v.history.length > 0 && (
          <Typography.Text type="secondary">
            历史处理：
            {v.history.map((c) => (
              <span key={c.id} style={{ marginRight: 12 }}>
                {caseText(c)}
                {c.newRunId && (
                  <>
                    {' '}
                    → <Link to={`/runs/${c.newRunId}`}>新执行</Link>
                  </>
                )}
              </span>
            ))}
          </Typography.Text>
        )}
      </Flex>
      <Modal
        title="确认验收通过？"
        open={acceptSnap !== null}
        okText="确认通过"
        cancelText="取消"
        confirmLoading={decide.isPending}
        onOk={() => acceptSnap && accept(acceptSnap).catch(() => {})}
        onCancel={() => setAcceptSnap(null)}
      >
        <Typography.Paragraph>
          将结算 <b data-testid="confirm-settle">{acceptSnap?.settleCredits}</b> 积分，释放{' '}
          <b data-testid="confirm-release">{acceptSnap?.releaseCredits}</b> 积分。验收后不可撤销。
        </Typography.Paragraph>
      </Modal>
      <Modal
        title="拒绝成果"
        forceRender
        open={rejectSnap !== null}
        okText="提交"
        cancelText="取消"
        okButtonProps={{ danger: true }}
        confirmLoading={decide.isPending}
        onOk={() => rejectSnap && reject(rejectSnap).catch(() => {})}
        onCancel={() => setRejectSnap(null)}
      >
        <Typography.Paragraph type="secondary">
          {rejectSnap && rejectSnap.redoUsed >= rejectSnap.redoLimit
            ? '重做次数已用完，提交后将转人工处理。'
            : `拒绝后可选择重做（剩余 ${(rejectSnap?.redoLimit ?? 0) - (rejectSnap?.redoUsed ?? 0)} 次）。冻结积分在重做或人工处理前保持不变。`}
        </Typography.Paragraph>
        <Form form={form} layout="vertical">
          <Form.Item
            name="reason"
            label="拒绝原因"
            rules={[
              { required: true, whitespace: true, message: '请填写拒绝原因' },
              {
                min: REVIEW_LIMITS.reasonMin,
                max: REVIEW_LIMITS.reasonMax,
                message: `拒绝原因需 ${REVIEW_LIMITS.reasonMin}–${REVIEW_LIMITS.reasonMax} 个字符`,
              },
            ]}
          >
            <Input.TextArea rows={4} maxLength={REVIEW_LIMITS.reasonMax} showCount />
          </Form.Item>
          <Form.Item
            name="expectation"
            label="期望结果（可选）"
            rules={[{ max: REVIEW_LIMITS.expectationMax }]}
          >
            <Input.TextArea rows={3} maxLength={REVIEW_LIMITS.expectationMax} showCount />
          </Form.Item>
        </Form>
      </Modal>
    </Card>
  );
}
