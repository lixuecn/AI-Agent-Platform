import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Card, Descriptions, Flex, Popconfirm, Tag, Typography } from 'antd';
import dayjs from 'dayjs';
import {
  DATA_POLICY_LABELS,
  SWITCH_REASON_LABELS,
  SWITCH_REQUEST_STATUS_LABELS,
  type SwitchAgentView,
  type SwitchRequestView,
} from '@agent-studio/contracts';
import { api, ApiError } from '../../lib/api-client';
import { JOBS_KEY } from '../jobs/api';

const time = (t: string | null) => (t ? dayjs(t).format('YYYY-MM-DD HH:mm') : '—');
const policy = (p: string) => DATA_POLICY_LABELS[p as keyof typeof DATA_POLICY_LABELS] ?? p;
const agent = (a: SwitchAgentView) =>
  `${a.agentName} v${a.version}（${a.developerName}，${a.serviceCredits} 积分，${policy(a.dataPolicy)}）`;

/** 确认 / 拒绝切换（21 REQ-003）：确认时带上页面看到的补冻结额，与服务端计算不一致返回 409，提示刷新。 */
function useResolveSwitch(jobId: string, runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ r, action }: { r: SwitchRequestView; action: 'confirm' | 'reject' }) =>
      api.post<SwitchRequestView>(
        `/switch-requests/${encodeURIComponent(r.id)}/${action}`,
        action === 'confirm' ? { expectedExtraHoldCredits: r.extraHoldCredits } : {},
      ),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: [...JOBS_KEY, 'run', runId] });
      void qc.invalidateQueries({ queryKey: [...JOBS_KEY, 'detail', jobId] });
      void qc.invalidateQueries({ queryKey: ['credits'] });
    },
  });
}

/**
 * 切换确认请求（21 REQ-003）：原服务确定未交付、候选超出下单时确认的范围时，任务暂停在该节点等待确认。
 * 显示原服务、新服务、价格变化、需补冻结的积分与会发给新服务的数据；确认后才调用新服务。
 */
export function SwitchRequests({
  jobId,
  runId,
  requests,
}: {
  jobId: string;
  runId: string;
  requests: SwitchRequestView[];
}) {
  const resolve = useResolveSwitch(jobId, runId);
  if (requests.length === 0) return null;
  const pending = requests.filter((r) => r.status === 'PENDING');
  const done = requests.filter((r) => r.status !== 'PENDING');
  const err = resolve.error instanceof ApiError ? resolve.error : null;
  return (
    <Flex vertical gap={12}>
      {pending.map((r) => (
        <Card
          key={r.id}
          className="glass"
          size="small"
          title={
            <span>
              <Tag color="orange">等待确认</Tag>更换服务{r.nodeLabel ? ` · ${r.nodeLabel}` : ''}
            </span>
          }
          data-testid="switch-request"
        >
          <Flex vertical gap={12}>
            <Alert
              type="warning"
              showIcon
              message={`原服务未交付：${r.failure.message}`}
              description={`需要你确认的原因：${r.reasons.map((x) => SWITCH_REASON_LABELS[x] ?? x).join('；')}。确认前不会调用新服务；原服务不收费。`}
            />
            <Descriptions size="small" column={1} bordered>
              <Descriptions.Item label="原服务">{agent(r.from)}</Descriptions.Item>
              <Descriptions.Item label="新服务">{agent(r.to)}</Descriptions.Item>
              <Descriptions.Item label="价格变化">
                {r.priceDelta === 0
                  ? '不变'
                  : r.priceDelta > 0
                    ? `贵 ${r.priceDelta} 积分`
                    : `便宜 ${-r.priceDelta} 积分`}
                （验收后按实际交付的服务结算）
              </Descriptions.Item>
              <Descriptions.Item label="需补冻结">
                <span data-testid="switch-extra-hold">
                  {r.extraHoldCredits > 0 ? `${r.extraHoldCredits} 积分` : '不需要'}
                </span>
              </Descriptions.Item>
              <Descriptions.Item label="发给新服务的数据">
                <div>输入字段：{r.fields.join('、') || '无'}</div>
                <div>附件：{r.attachments.map((a) => a.filename).join('、') || '无'}</div>
                <div>数据政策：{policy(r.from.dataPolicy)} → {policy(r.to.dataPolicy)}</div>
              </Descriptions.Item>
              <Descriptions.Item label="有效期至">
                {time(r.expiresAt)}（过期视为拒绝）
              </Descriptions.Item>
            </Descriptions>
            {err && <Alert type="error" showIcon message={err.message} />}
            <Flex gap={8}>
              <Popconfirm
                title="确认更换服务？"
                description={
                  r.extraHoldCredits > 0
                    ? `将再冻结 ${r.extraHoldCredits} 积分，并把上述数据发给新服务。`
                    : '将把上述数据发给新服务。'
                }
                okText="确认更换"
                cancelText="再想想"
                onConfirm={() => resolve.mutate({ r, action: 'confirm' })}
              >
                <Button type="primary" loading={resolve.isPending} data-testid="switch-confirm">
                  确认更换
                </Button>
              </Popconfirm>
              <Popconfirm
                title="不更换服务？"
                description="该节点将按失败处理，未交付的部分不收费。"
                okText="不更换"
                cancelText="再想想"
                onConfirm={() => resolve.mutate({ r, action: 'reject' })}
              >
                <Button disabled={resolve.isPending} data-testid="switch-reject">
                  不更换
                </Button>
              </Popconfirm>
            </Flex>
          </Flex>
        </Card>
      ))}
      {done.length > 0 && (
        <Card className="glass" size="small" title="更换服务记录">
          {done.map((r) => (
            <Typography.Text key={r.id} style={{ display: 'block' }}>
              <Tag>{SWITCH_REQUEST_STATUS_LABELS[r.status]}</Tag>
              {r.nodeLabel ? `${r.nodeLabel}：` : ''}
              {r.from.agentName} → {r.to.agentName}（{time(r.resolvedAt)}）
            </Typography.Text>
          ))}
        </Card>
      )}
    </Flex>
  );
}
