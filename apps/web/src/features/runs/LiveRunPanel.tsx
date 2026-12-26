import { Alert, Card, Descriptions, Flex, Select, Table, Tag, Timeline, Typography } from 'antd';
import dayjs from 'dayjs';
import { useMemo, useState } from 'react';
import type { NodeRunView, RunEventView, RunView } from '@agent-studio/contracts';
import {
  EVENT_LABELS,
  HOLD_STATUS_LABELS,
  INVOCATION_STATUS_LABELS,
  NODE_STATUS_LABELS,
  RUN_STATUS_COLORS,
  RUN_STATUS_LABELS,
} from '../jobs/labels';
import { type GraphNodeState, WorkflowGraph } from '../workflows/WorkflowGraph';
import { ArtifactList } from './ArtifactList';
import { SafeMarkdown } from './SafeMarkdown';
import type { StreamState } from './useLiveRun';

const time = (t: string | null) => (t ? dayjs(t).format('YYYY-MM-DD HH:mm:ss') : '—');
/** 日志里的说明截断显示（服务端已只保存摘要） */
const MAX_MESSAGE = 200;
const truncate = (s: string) => (s.length > MAX_MESSAGE ? `${s.slice(0, MAX_MESSAGE)}…` : s);

function nodeStatusTag(n: NodeRunView) {
  if (n.processingArtifacts) return <Tag color="processing">产物处理中</Tag>;
  return <Tag>{NODE_STATUS_LABELS[n.status]}</Tag>;
}

const nodeName = (n: NodeRunView) => n.label ?? `节点 ${n.nodeKey}`;

/** 20：服务方推送的流式片段（已合并），按节点拼接；最终输出出现后不再显示 */
interface StreamPreview {
  text: string;
  truncated: boolean;
}

function streamPreviews(events: RunEventView[]): Map<string, StreamPreview> {
  const map = new Map<string, StreamPreview>();
  for (const e of events) {
    const key = e.payload.nodeId;
    if (!key) continue;
    if (e.type === 'message.delta' && e.payload.text) {
      const cur = map.get(key) ?? { text: '', truncated: false };
      cur.text += e.payload.text;
      map.set(key, cur);
    } else if (e.type === 'message.delta_truncated') {
      const cur = map.get(key) ?? { text: '', truncated: false };
      cur.truncated = true;
      map.set(key, cur);
    }
  }
  return map;
}

const LIVE_NODE = new Set(['RUNNING', 'WAITING_EXTERNAL']);

function NodeCard({
  n,
  template,
  stream,
}: {
  n: NodeRunView;
  template?: boolean;
  stream?: StreamPreview;
}) {
  const inv = n.invocation;
  const title = template
    ? `${nodeName(n)}${n.required ? '' : '（可选）'} · ${n.agentName} v${n.version}`
    : `${n.agentName} v${n.version}`;
  return (
    <Card
      size="small"
      title={title}
      extra={nodeStatusTag(n)}
      data-testid={template ? `node-card-${n.nodeKey}` : undefined}
    >
      <Flex vertical gap={8}>
        {n.errorMessage && (
          <Alert type="error" showIcon message={n.errorMessage} description={n.errorCode} />
        )}
        {(n.replacedInvocations ?? []).length > 0 && (
          // 21：故障切换前失败的原调用（保留可查）
          <div data-testid="node-replaced">
            {n.replacedInvocations.map((r) => (
              <Typography.Text key={r.id} type="secondary" style={{ display: 'block' }}>
                已切换：原服务 {r.agentName} v{r.version} 未交付（{r.errorCode ?? r.status}
                {r.errorMessage ? `：${r.errorMessage}` : ''}），不收费
              </Typography.Text>
            ))}
          </div>
        )}
        {stream && n.outputText === null && LIVE_NODE.has(n.status) && (
          <div data-testid="node-stream">
            <Typography.Text type="secondary">实时内容（服务方推送，仅供预览）：</Typography.Text>
            <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', marginBottom: 0 }}>
              {stream.text}
            </Typography.Paragraph>
            {stream.truncated && (
              <Typography.Text type="warning">
                实时内容超过上限，后续片段不再显示，请以完成后的结果为准
              </Typography.Text>
            )}
          </div>
        )}
        {n.outputText !== null && (
          <div>
            <Typography.Text type="secondary">
              结果{n.simulated ? '（模拟结果）' : ''}：
            </Typography.Text>
            <div data-testid="node-output">
              <SafeMarkdown text={n.outputText} />
            </div>
          </div>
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

/** 进度：不伪造百分比，只显示已完成节点数或不确定状态（REQ-004.02）。 */
function progressText(run: RunView): string {
  const done = run.nodes.filter((n) => n.status === 'SUCCEEDED' || n.status === 'SKIPPED').length;
  const base = `已完成节点 ${done} / ${run.nodes.length}`;
  if (run.workflow) {
    const running = run.nodes.filter((n) =>
      ['READY', 'RUNNING', 'WAITING_EXTERNAL'].includes(n.status),
    );
    if (running.length > 0) return `${base}，进行中：${running.map(nodeName).join('、')}`;
  }
  if (run.nodes.some((n) => n.processingArtifacts)) return `${base}，产物处理中`;
  if (run.status === 'WAITING_EXTERNAL') return `${base}，等待服务方结果`;
  if (run.status === 'RETRY_WAIT') return `${base}，等待重试`;
  return base;
}

function eventDetail(e: RunEventView): string {
  const p = e.payload;
  const parts: string[] = [];
  if (p.attemptNo) parts.push(`第 ${p.attemptNo} 次`);
  if (p.count !== undefined && e.type === 'node.artifacts_processing')
    parts.push(`${p.count} 个产物`);
  if (p.credits !== undefined) parts.push(`${p.credits} 积分`);
  if (p.status && e.type === 'credit.updated') parts.push(HOLD_STATUS_LABELS[p.status] ?? p.status);
  if (p.message) parts.push(truncate(p.message));
  if (p.errorCode) parts.push(`（${p.errorCode}）`);
  return parts.join('，');
}

/** 日志：分配、调用受理、重试、状态不明、错误摘要、产物入库、费用变化；按节点筛选（REQ-004.03）。 */
function EventLog({ run, events }: { run: RunView; events: RunEventView[] }) {
  const [node, setNode] = useState<string>('');
  // 流式片段在节点卡片中展示，不进入日志（数量多且不是状态变化）
  const shown = useMemo(
    () =>
      events.filter(
        (e) => e.type !== 'message.delta' && (!node || e.payload.nodeId === node),
      ),
    [events, node],
  );
  return (
    <Card
      size="small"
      title="执行日志"
      extra={
        run.nodes.length > 0 && (
          <Select
            size="small"
            style={{ width: 160 }}
            value={node}
            onChange={setNode}
            aria-label="按节点筛选"
            options={[
              { value: '', label: '全部节点' },
              ...run.nodes.map((n) => ({ value: n.nodeKey, label: nodeName(n) })),
            ]}
          />
        )
      }
    >
      <Timeline
        data-testid="event-log"
        items={shown.map((e) => ({
          key: e.seq,
          children: (
            <span data-seq={e.seq}>
              {EVENT_LABELS[e.type] ?? e.type}
              {eventDetail(e) ? `：${eventDetail(e)}` : ''}
              <Typography.Text type="secondary" style={{ marginLeft: 8, fontSize: 12 }}>
                {time(e.createdAt)}
              </Typography.Text>
            </span>
          ),
        }))}
      />
    </Card>
  );
}

/**
 * 模板任务运行图（15 REQ-005）：冻结版本的只读图，节点颜色随实时快照变化；
 * 点击节点查看结果、调用与错误（刷新后由快照恢复）。
 */
function RunGraph({ run, streams }: { run: RunView; streams: Map<string, StreamPreview> }) {
  const wf = run.workflow!;
  const [selected, setSelected] = useState<string | null>(null);
  const states = useMemo<Record<string, GraphNodeState>>(
    () =>
      Object.fromEntries(
        run.nodes.map((n) => [
          n.nodeKey,
          {
            status: n.status,
            processing: n.processingArtifacts,
            unknown: n.invocation?.status === 'UNKNOWN',
          },
        ]),
      ),
    [run.nodes],
  );
  const subtitles = useMemo(
    () => Object.fromEntries(run.nodes.map((n) => [n.nodeKey, `${n.agentName} v${n.version}`])),
    [run.nodes],
  );
  // 默认显示：选中的节点；否则失败的节点；否则最终输出节点
  const focus =
    run.nodes.find((n) => n.nodeKey === selected) ??
    run.nodes.find((n) => n.status === 'FAILED') ??
    run.nodes.find((n) => wf.outputNodeIds.includes(n.nodeKey) && n.status === 'SUCCEEDED') ??
    null;
  return (
    <Flex vertical gap={12}>
      <Typography.Text type="secondary">
        工作流：{wf.name}（v{wf.version}）
        {wf.deadlineAt ? `，最晚 ${time(wf.deadlineAt)} 结束` : ''}
      </Typography.Text>
      <WorkflowGraph
        definition={wf.definition}
        states={states}
        subtitles={subtitles}
        selected={focus?.nodeKey ?? null}
        onSelect={setSelected}
      />
      {focus ? (
        <>
          <NodeCard n={focus} template stream={streams.get(focus.nodeKey)} />
          <Card size="small" title={`${nodeName(focus)} 的产物`}>
            <ArtifactList items={run.artifacts.filter((x) => x.nodeKey === focus.nodeKey)} />
          </Card>
        </>
      ) : (
        <Typography.Text type="secondary">点击节点查看结果与调用详情</Typography.Text>
      )}
    </Flex>
  );
}

/** Run 实时详情面板（14 REQ-004/005）：连接状态、进度、费用、节点与输出、产物、日志。 */
export function LiveRunPanel({
  run,
  events,
  stream,
}: {
  run: RunView;
  events: RunEventView[];
  stream: StreamState;
}) {
  const streams = useMemo(() => streamPreviews(events), [events]);
  return (
    <Flex vertical gap={12}>
      {stream === 'reconnecting' && (
        <Alert
          type="warning"
          showIcon
          message="连接中断，正在重连"
          data-testid="stream-reconnecting"
        />
      )}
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
          <Tag color={RUN_STATUS_COLORS[run.status]} data-testid="run-status">
            {RUN_STATUS_LABELS[run.status]}
          </Tag>
        </Descriptions.Item>
        <Descriptions.Item label="进度">
          <span data-testid="run-progress">{progressText(run)}</span>
        </Descriptions.Item>
        <Descriptions.Item label="第几次执行">{run.runNo}</Descriptions.Item>
        <Descriptions.Item label="报价合计">{run.cost.quotedTotal} 积分</Descriptions.Item>
        <Descriptions.Item label="冻结">
          {run.cost.held} 积分（{HOLD_STATUS_LABELS[run.cost.holdStatus] ?? run.cost.holdStatus}）
        </Descriptions.Item>
        <Descriptions.Item label="已结算 / 已退回">
          {run.cost.settled} / {run.cost.released} 积分
        </Descriptions.Item>
        {run.errorMessage && (
          <Descriptions.Item label="错误" span={2}>
            {truncate(run.errorMessage)}（{run.errorCode}）
          </Descriptions.Item>
        )}
      </Descriptions>
      {run.workflow ? (
        <RunGraph run={run} streams={streams} />
      ) : (
        run.nodes.map((n) => <NodeCard key={n.id} n={n} stream={streams.get(n.nodeKey)} />)
      )}
      <Card size="small" title={run.workflow ? '全部产物' : '产物'}>
        <ArtifactList items={run.artifacts} />
      </Card>
      <EventLog run={run} events={events} />
    </Flex>
  );
}
