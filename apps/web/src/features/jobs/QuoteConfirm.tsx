import { Alert, Button, Card, Checkbox, Descriptions, Flex, List, Tag, Typography } from 'antd';
import { useEffect, useMemo, useState } from 'react';
import { DATA_POLICY_LABELS, type QuoteView } from '@agent-studio/contracts';
import { ApiError } from '../../lib/api-client';
import { newIdempotencyKey, useCreateJob } from './api';

function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const STALE_CODES = new Set(['QUOTE_EXPIRED', 'QUOTE_STALE', 'DATA_CONSENT_MISMATCH']);

/**
 * 报价确认（13 REQ-002，PRD §11.2）：展示分配、费用、数据接收方与字段；勾选确认后提交。
 * 同一报价的重复点击使用同一幂等键，提交中按钮禁用；报价过期或失效时提示重新报价。
 */
export function QuoteConfirm({
  quote,
  onAccepted,
  onRequote,
}: {
  quote: QuoteView;
  onAccepted: (jobId: string) => void;
  onRequote: () => void;
}) {
  const [consent, setConsent] = useState(false);
  // 21：允许自动切换（默认不勾选）；指定服务的任务不提供，故障时只发确认请求
  const [autoSwitch, setAutoSwitch] = useState(false);
  const canAutoSwitch = quote.mode !== 'agent';
  const key = useMemo(() => newIdempotencyKey(), [quote.quoteId]);
  const create = useCreateJob();
  const now = useNow();
  const left = Math.max(0, Math.floor((new Date(quote.expiresAt).getTime() - now) / 1000));
  const expired = left === 0;
  const err = create.error instanceof ApiError ? create.error : null;
  // 结果不明（网络中断或 5xx）：原请求可能已受理。保留报价与幂等键，只允许用同一键重试取回首次结果，
  // 不提供重新报价（新报价会用新键再次冻结，CR）
  const uncertain =
    !!create.error && !(create.error instanceof ApiError && create.error.status < 500);
  const stale = !uncertain && (expired || (err && STALE_CODES.has(err.code)));
  const locked = create.isPending || uncertain;

  const submit = () =>
    create.mutate(
      {
        key,
        body: {
          quoteId: quote.quoteId,
          budgetCredits: quote.budgetCredits,
          confirmedDataRecipients: quote.dataRecipients.map((r) => r.agentId),
          ...(canAutoSwitch && autoSwitch ? { allowAutoSwitch: true } : {}),
        },
      },
      { onSuccess: (r) => onAccepted(r.jobId) },
    );

  return (
    <Card className="glass" title="报价确认">
      <Flex vertical gap={16}>
        <List
          header={<Typography.Text strong>执行服务</Typography.Text>}
          dataSource={quote.assignments}
          rowKey={(a) => a.subtaskKey}
          renderItem={(a) => (
            <List.Item>
              <Flex vertical gap={4} style={{ width: '100%' }}>
                <Flex justify="space-between" wrap>
                  <Typography.Text strong>
                    {a.label && <Tag color="blue">{a.label}</Tag>}
                    {a.agentName} <Tag>v{a.version}</Tag>
                    <Tag>{a.executionMode === 'async' ? '异步' : '同步'}</Tag>
                  </Typography.Text>
                  <Typography.Text>{a.serviceCredits} 积分</Typography.Text>
                </Flex>
                <Typography.Text type="secondary">
                  推荐原因：{a.reasons.join('；') || '—'}
                </Typography.Text>
              </Flex>
            </List.Item>
          )}
        />
        {quote.alternatives.length > 0 && (
          <Typography.Text type="secondary">
            其他候选：
            {quote.alternatives.map((c) => `${c.agentName}（${c.totalCredits} 积分）`).join('、')}
          </Typography.Text>
        )}
        <Descriptions size="small" column={1} bordered>
          {quote.workflow && (
            <Descriptions.Item label="工作流">
              {quote.workflow.name}（v{quote.workflow.version}，执行期间不受模板修改影响）
            </Descriptions.Item>
          )}
          <Descriptions.Item label="服务费">{quote.serviceCredits} 积分</Descriptions.Item>
          <Descriptions.Item label="平台费">{quote.platformFeeCredits} 积分</Descriptions.Item>
          <Descriptions.Item label="报价合计">
            <Typography.Text strong>{quote.quotedTotalCredits} 积分</Typography.Text>
          </Descriptions.Item>
          <Descriptions.Item label="冻结预算">
            {quote.budgetCredits} 积分（可用 {quote.availableCredits}；验收后按实际结算，余额退回）
          </Descriptions.Item>
          <Descriptions.Item label="报价有效期">
            {expired ? '已过期' : `${Math.floor(left / 60)} 分 ${left % 60} 秒`}
          </Descriptions.Item>
        </Descriptions>
        <Alert
          type="warning"
          showIcon
          message="数据外发确认"
          description={
            <Flex vertical gap={8}>
              {quote.dataRecipients.map((r) => (
                <div key={r.nodeId ?? r.agentId}>
                  {r.nodeLabel && <Tag color="blue">{r.nodeLabel}</Tag>}
                  以下数据将发送给 <Typography.Text strong>{r.developerName}</Typography.Text>{' '}
                  提供的服务「{r.agentName}」（{DATA_POLICY_LABELS[r.dataPolicy] ?? r.dataPolicy}
                  ）：
                  <div>输入字段：{r.fields.join('、') || '无'}</div>
                  <div>附件：{r.attachments.map((x) => x.filename).join('、') || '无'}</div>
                  {r.upstream && r.upstream.length > 0 && (
                    <div>
                      上游节点输出：
                      {r.upstream
                        .map(
                          (u) =>
                            `${u.nodeLabel}（${u.kind === 'artifacts' ? '产物' : u.kind === 'json' ? '结构化字段' : '文本'}）`,
                        )
                        .join('、')}
                    </div>
                  )}
                </div>
              ))}
            </Flex>
          }
        />
        <Checkbox checked={consent} onChange={(e) => setConsent(e.target.checked)}>
          我已确认把以上数据发送给这些服务方，并冻结 {quote.budgetCredits} 积分
        </Checkbox>
        {canAutoSwitch && (
          <Flex vertical gap={2}>
            <Checkbox
              checked={autoSwitch}
              onChange={(e) => setAutoSwitch(e.target.checked)}
              data-testid="allow-auto-switch"
              disabled={locked}
            >
              服务确定失败时，允许自动切换到兼容的服务
            </Checkbox>
            <Typography.Text type="secondary" style={{ marginLeft: 24 }}>
              只切换到价格不高于原报价、数据政策不更宽松的服务，并把上面相同的数据发给新服务；
              超出这个范围时会先请你确认。不勾选则每次切换都需要你确认。结果不明时不会切换。
            </Typography.Text>
          </Flex>
        )}
        {stale ? (
          <Alert
            type="error"
            showIcon
            message={err && STALE_CODES.has(err.code) ? err.message : '报价已过期，请重新报价'}
            action={
              // 提交结果未知时不能离开：原请求可能已受理，新报价会用新的幂等键再次冻结（CR）
              <Button onClick={onRequote} disabled={locked}>
                重新报价
              </Button>
            }
          />
        ) : uncertain ? (
          <Alert
            type="warning"
            showIcon
            message="提交结果未知"
            description="任务可能已经受理。请再次点击确认提交，以同一请求取回受理结果；不会重复冻结积分。"
          />
        ) : (
          err && <Alert type="error" showIcon message={err.message} />
        )}
        <Flex gap={8}>
          <Button
            type="primary"
            disabled={!consent || !!stale}
            loading={create.isPending}
            onClick={submit}
          >
            确认提交
          </Button>
          <Button onClick={onRequote} disabled={locked}>
            修改需求
          </Button>
        </Flex>
      </Flex>
    </Card>
  );
}
