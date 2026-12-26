import { CheckCircleFilled, ExclamationCircleFilled } from '@ant-design/icons';
import {
  Alert,
  App,
  Button,
  Card,
  Descriptions,
  Flex,
  Input,
  Modal,
  Popconfirm,
  Radio,
  Tag,
  Typography,
} from 'antd';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import {
  type AgentDetailView,
  CREDENTIAL_SECRET_MAX_LENGTH,
  CREDENTIAL_SECRET_MIN_LENGTH,
  normalizeHostname,
  putCredentialSchema,
  VERIFICATION_METHOD_LABELS,
  type VerificationMethod,
  WEBHOOK_SECRET_GRACE_HOURS,
} from '@agent-studio/contracts';
import { ErrorState, Loading } from '../../../components/state';
import { errorMessage } from '../../../features/auth/form';
import {
  useCheckOwnership,
  useCreateChallenge,
  REGISTRY_KEY,
  useCredential,
  useOwnership,
  useRevokeCredential,
  useRotateWebhookSecret,
  useSaveCredential,
  useWebhookSecret,
} from '../../../features/registry/api';

const fmt = (t: string | null) => (t ? new Date(t).toLocaleString('zh-CN') : '—');

/** 归属验证（08 REQ-001、REQ-005）：生成挑战 → 按说明配置 → 检查。按主机判定，180 天内可复用。 */
function OwnershipCard({ agent, editable }: { agent: AgentDetailView; editable: boolean }) {
  const { message } = App.useApp();
  const ownership = useOwnership(agent.id, agent.draftRevision);
  const create = useCreateChallenge(agent.id);
  const check = useCheckOwnership(agent.id);
  const [method, setMethod] = useState<VerificationMethod>('dns');

  if (ownership.isLoading) return <Loading />;
  if (!ownership.data)
    return <ErrorState error={ownership.error} onRetry={() => void ownership.refetch()} />;
  const o = ownership.data;
  const challenge = o.challenge;

  return (
    <Card className="soft-card" title="域名归属验证">
      {!o.host ? (
        <Typography.Text type="secondary">请先在“配置”中填写并保存执行地址。</Typography.Text>
      ) : (
        <Flex vertical gap={16}>
          <Descriptions size="small" column={1}>
            <Descriptions.Item label="主机">
              <Typography.Text code data-testid="ownership-host">
                {o.host}
              </Typography.Text>
            </Descriptions.Item>
            <Descriptions.Item label="状态">
              <span data-testid="ownership-status">
                {o.status === 'VERIFIED' && (
                  <Tag color="green" icon={<CheckCircleFilled />}>
                    已验证
                  </Tag>
                )}
                {o.status === 'EXPIRED' && <Tag color="orange">验证已过期</Tag>}
                {o.status === 'NONE' && <Tag>未验证</Tag>}
              </span>
            </Descriptions.Item>
            {o.status !== 'NONE' && (
              <Descriptions.Item label="有效期至">{fmt(o.validUntil)}</Descriptions.Item>
            )}
          </Descriptions>
          {o.status === 'VERIFIED' && (
            <Typography.Text type="secondary">
              验证结果按主机保存：180 天内你在此主机上的其他服务无需重复验证。
            </Typography.Text>
          )}

          {editable && (
            <Flex gap={12} align="center" wrap>
              <Radio.Group
                value={method}
                onChange={(e) => setMethod(e.target.value as VerificationMethod)}
                options={(['dns', 'http'] as const).map((m) => ({
                  value: m,
                  label: VERIFICATION_METHOD_LABELS[m],
                }))}
              />
              <Button
                loading={create.isPending}
                onClick={() =>
                  create.mutate(method, {
                    onSuccess: () => message.success('已生成验证挑战'),
                    onError: (err) => message.error(errorMessage(err)),
                  })
                }
              >
                {challenge ? '重新生成挑战' : '生成验证挑战'}
              </Button>
            </Flex>
          )}

          {challenge && (
            <Alert
              type="info"
              showIcon
              message={
                challenge.method === 'dns'
                  ? '在域名解析中添加以下 TXT 记录，生效后点击“检查”'
                  : '在服务上发布以下文件（内容为验证值，不能重定向），然后点击“检查”'
              }
              description={
                <Flex vertical gap={8}>
                  {challenge.recordName && (
                    <span>
                      记录名：
                      <Typography.Text code copyable data-testid="challenge-location">
                        {challenge.recordName}
                      </Typography.Text>
                    </span>
                  )}
                  {challenge.fileUrl && (
                    <span>
                      文件地址：
                      <Typography.Text code copyable data-testid="challenge-location">
                        {challenge.fileUrl}
                      </Typography.Text>
                    </span>
                  )}
                  <span>
                    验证值：
                    <Typography.Text code copyable data-testid="challenge-value">
                      {challenge.value}
                    </Typography.Text>
                  </span>
                  <Typography.Text type="secondary">
                    挑战有效期至 {fmt(challenge.expiresAt)}
                  </Typography.Text>
                  {challenge.lastError && (
                    <Typography.Text type="danger" data-testid="challenge-error">
                      <ExclamationCircleFilled /> 最近一次检查（{fmt(challenge.lastCheckedAt)}）：
                      {challenge.lastError}
                    </Typography.Text>
                  )}
                  <div>
                    <Button
                      type="primary"
                      loading={check.isPending}
                      onClick={() =>
                        check.mutate(undefined, {
                          onSuccess: () => message.success('域名归属验证通过'),
                          onError: (err) => message.error(errorMessage(err)),
                        })
                      }
                    >
                      检查
                    </Button>
                  </div>
                </Flex>
              }
            />
          )}
        </Flex>
      )}
    </Card>
  );
}

/** 服务凭据（08 REQ-002、REQ-005）：只写不回显，只显示末尾 4 位与更新时间。 */
function CredentialCard({ agent, editable }: { agent: AgentDetailView; editable: boolean }) {
  const { message } = App.useApp();
  const credential = useCredential(agent.id, agent.draftRevision);
  const saveCredential = useSaveCredential(agent.id);
  const qc = useQueryClient();
  const revoke = useRevokeCredential(agent.id);
  const [secret, setSecret] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 凭据绑定页面显示的主机；主机变化时清空尚未提交的输入，避免把为旧主机准备的 Token 绑到新主机
  const host = normalizeHostname((agent.draft as { executeUrl?: unknown }).executeUrl);
  useEffect(() => {
    setSecret('');
    setError(null);
  }, [host]);
  const viewHost = credential.data?.host;
  useEffect(() => {
    if (credential.data && viewHost !== host) void qc.invalidateQueries({ queryKey: REGISTRY_KEY });
  }, [credential.data, viewHost, host, qc]);

  if (credential.isLoading) return <Loading />;
  if (credential.isError)
    return <ErrorState error={credential.error} onRetry={() => void credential.refetch()} />;
  const view = credential.data ?? null;
  // 视图的主机与页面显示的主机不一致（另一页面换了主机）：不展示另一主机的状态，也不允许操作
  const mismatch = !!view && view.host !== host;
  const c = mismatch ? null : view;
  const active = c?.status === 'ACTIVE';
  // 凭据按主机绑定：当前执行地址主机上是否可用
  const configured = active && c.hostConfigured;

  const save = async () => {
    if (!host) {
      setError('请先在配置中填写执行地址');
      return;
    }
    const expectedRevision = c?.revision ?? 0;
    const parsed = putCredentialSchema.safeParse({
      authType: 'bearer',
      secret,
      expectedRevision,
      expectedHost: host,
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? '凭据不合法');
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await saveCredential(secret, expectedRevision, host);
      // 明文只在提交时使用，成功后立即从页面状态清除
      setSecret('');
      message.success(configured ? '凭据已替换' : '凭据已保存');
    } catch (err) {
      message.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="soft-card" title="服务凭据">
      <Flex vertical gap={16}>
        <Typography.Text type="secondary">
          平台调用你的服务时，在 Authorization 请求头中携带此 Bearer
          Token。凭据加密保存，保存后不再显示原文。 请不要填写模型供应商的 API
          Key，平台不需要也不保存它。
        </Typography.Text>
        <Descriptions size="small" column={1}>
          <Descriptions.Item label="目标主机">
            <Typography.Text code data-testid="credential-host">
              {host ?? '未填写执行地址'}
            </Typography.Text>
          </Descriptions.Item>
          <Descriptions.Item label="状态">
            {configured && <Tag color="green">已配置</Tag>}
            {active && !c.hostConfigured && (
              <Tag color="orange" data-testid="credential-host-missing">
                当前主机未配置
              </Tag>
            )}
            {c?.status === 'REVOKED' && <Tag color="red">已撤销</Tag>}
            {!c && <Tag>未配置</Tag>}
          </Descriptions.Item>
          {configured && (
            <Descriptions.Item label="凭据">
              <Typography.Text code data-testid="credential-mask">
                ••••{c.maskedTail}
              </Typography.Text>
            </Descriptions.Item>
          )}
          {c && <Descriptions.Item label="更新时间">{fmt(c.updatedAt)}</Descriptions.Item>}
        </Descriptions>
        {mismatch && (
          <Alert
            type="warning"
            showIcon
            data-testid="credential-host-changed"
            message="执行地址的主机已在其他页面变更，正在刷新…"
          />
        )}
        {editable && !mismatch && (
          <Flex vertical gap={8}>
            <Input.Password
              placeholder={configured ? '输入新的凭据以替换' : '输入服务访问凭据'}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              autoComplete="new-password"
              visibilityToggle={false}
              maxLength={CREDENTIAL_SECRET_MAX_LENGTH}
              aria-label="服务凭据"
              status={error ? 'error' : undefined}
            />
            <Typography.Text type={error ? 'danger' : 'secondary'}>
              {error ??
                `${CREDENTIAL_SECRET_MIN_LENGTH}–${CREDENTIAL_SECRET_MAX_LENGTH} 个可见 ASCII 字符，不能有空格`}
            </Typography.Text>
            <Flex gap={12}>
              <Button type="primary" loading={saving} onClick={() => void save()}>
                {configured ? '替换凭据' : '保存凭据'}
              </Button>
              {active && (
                <Popconfirm
                  title="撤销后引用此凭据的已发布版本将无法被调用，确定撤销？"
                  onConfirm={() =>
                    revoke.mutate(c.revision, {
                      onSuccess: () => message.success('凭据已撤销'),
                      onError: (err) => message.error(errorMessage(err)),
                    })
                  }
                >
                  <Button danger loading={revoke.isPending}>
                    撤销凭据
                  </Button>
                </Popconfirm>
              )}
            </Flex>
          </Flex>
        )}
      </Flex>
    </Card>
  );
}

/**
 * 回调签名密钥（20 REQ-001）：服务方用它对推送到平台的回调签名。与服务凭据、模型 Key 无关。
 * 明文只在生成后的弹窗中显示一次，关闭即从页面清除；轮换后旧密钥保留 24 小时宽限期。
 */
function WebhookCard({ agent, editable }: { agent: AgentDetailView; editable: boolean }) {
  const { message } = App.useApp();
  const view = useWebhookSecret(agent.id);
  const rotate = useRotateWebhookSecret(agent.id);
  const [busy, setBusy] = useState(false);
  const [plain, setPlain] = useState<string | null>(null);

  if (view.isLoading) return <Loading />;
  if (!view.data) return <ErrorState error={view.error} onRetry={() => void view.refetch()} />;
  const w = view.data;

  const generate = async () => {
    setBusy(true);
    try {
      const created = await rotate(w.version);
      setPlain(created.secret);
    } catch (err) {
      message.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="soft-card" title="回调签名密钥（可选）">
      <Flex vertical gap={16}>
        <Typography.Text type="secondary">
          异步服务可以把任务状态主动推送到下面的回调地址，平台收到终态后会立即查询确认，比单纯轮询更及时。
          请求需用此密钥签名：X-Signature = v1= + HMAC-SHA256(密钥, 时间戳 + "." + 事件 ID + "."
          + 原始请求体)。它与服务凭据、模型 Key 不同，不配置时平台照常轮询。
        </Typography.Text>
        <Descriptions size="small" column={1}>
          <Descriptions.Item label="回调地址">
            <Typography.Text code copyable data-testid="webhook-url">
              {w.webhookUrl}
            </Typography.Text>
          </Descriptions.Item>
          <Descriptions.Item label="当前密钥">
            {w.current ? (
              <Typography.Text code data-testid="webhook-mask">
                ••••{w.current.maskedTail}（第 {w.current.version} 版，{fmt(w.current.createdAt)}）
              </Typography.Text>
            ) : (
              <Tag data-testid="webhook-none">未生成</Tag>
            )}
          </Descriptions.Item>
          {w.previous && (
            <Descriptions.Item label="旧密钥">
              <span data-testid="webhook-previous">
                ••••{w.previous.maskedTail}，{fmt(w.previous.validUntil)} 前仍可验签
              </span>
            </Descriptions.Item>
          )}
        </Descriptions>
        {editable &&
          (w.current ? (
            <Popconfirm
              title={`轮换后旧密钥在 ${WEBHOOK_SECRET_GRACE_HOURS} 小时内仍可使用，之后失效${w.previous ? '；宽限期内的更早密钥会立即失效' : ''}。确定轮换？`}
              onConfirm={() => void generate()}
            >
              <Button loading={busy}>轮换密钥</Button>
            </Popconfirm>
          ) : (
            <Button type="primary" loading={busy} onClick={() => void generate()}>
              生成密钥
            </Button>
          ))}
      </Flex>
      {/* 关闭即卸载：antd 弹窗在关闭动画期间会保留旧内容，明文不能多留在页面上 */}
      {plain !== null && (
        <Modal
          open
          title="回调签名密钥"
          onCancel={() => setPlain(null)}
          onOk={() => setPlain(null)}
          okText="我已保存"
          cancelButtonProps={{ style: { display: 'none' } }}
          maskClosable={false}
        >
          <Flex vertical gap={12}>
            <Alert type="warning" showIcon message="密钥只显示这一次，请立即复制到服务端配置中。" />
            <Typography.Text code copyable data-testid="webhook-secret-plain">
              {plain}
            </Typography.Text>
          </Flex>
        </Modal>
      )}
    </Card>
  );
}

/** 接入（08、20）：域名归属验证、服务凭据与回调签名密钥。 */
export function AccessPanel({ agent }: { agent: AgentDetailView }) {
  const editable = agent.status !== 'DISABLED';
  return (
    <Flex vertical gap={16}>
      <OwnershipCard agent={agent} editable={editable} />
      <CredentialCard agent={agent} editable={editable} />
      <WebhookCard agent={agent} editable={editable} />
    </Flex>
  );
}
