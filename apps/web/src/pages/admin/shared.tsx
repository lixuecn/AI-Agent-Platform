import { useQueryClient } from '@tanstack/react-query';
import { Alert, Flex, Form, Input, Modal, Typography } from 'antd';
import dayjs from 'dayjs';
import { type ReactNode, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ADMIN_REASON_MAX, ADMIN_REASON_MIN } from '@agent-studio/contracts';
import { ErrorState, Forbidden } from '../../components/state';
import { SESSION_KEY } from '../../features/auth/session';
import { ApiError } from '../../lib/api-client';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 前端阻止的操作（如审核对象在弹窗打开后已变化）：错误信息直接显示 */
export class ActionBlocked extends Error {}

export const fmtTime = (t: string | null | undefined) =>
  t ? dayjs(t).format('YYYY-MM-DD HH:mm:ss') : '—';

export function ShortId({ id }: { id: string | null | undefined }) {
  if (!id) return <>—</>;
  return (
    <Typography.Text copyable={{ text: id }} type="secondary">
      {id.slice(0, 8)}
    </Typography.Text>
  );
}

export function SectionTitle({ title, desc }: { title: string; desc?: ReactNode }) {
  return (
    <Flex vertical gap={4}>
      <Typography.Title level={4} style={{ margin: 0 }}>
        {title}
      </Typography.Title>
      {desc && <Typography.Text type="secondary">{desc}</Typography.Text>}
    </Flex>
  );
}

/** 理由校验与接口一致（adminReasonSchema：去首尾空白后 5–500 字符） */
export const reasonRules = [
  {
    validator: (_: unknown, v: string | undefined) => {
      const len = (v ?? '').trim().length;
      if (len < ADMIN_REASON_MIN)
        return Promise.reject(new Error(`请填写理由（至少 ${ADMIN_REASON_MIN} 个字符）`));
      if (len > ADMIN_REASON_MAX)
        return Promise.reject(new Error(`理由最多 ${ADMIN_REASON_MAX} 个字符`));
      return Promise.resolve();
    },
  },
];

export const errorText = (e: unknown) =>
  e instanceof ApiError
    ? `${e.message}${e.requestId ? `（请求 ID：${e.requestId}）` : ''}`
    : e instanceof ActionBlocked
      ? e.message
      : '操作失败，请稍后重试';

export const isForbidden = (e: unknown) => e instanceof ApiError && e.status === 403;

/**
 * 详情加载失败：403（权限已被收回）显示无权限并重新确认会话（菜单与守卫随之更新），其他错误可重试。
 * 调用方在 error 存在时不得显示基于旧数据的操作（CR 第二批 I-05）
 */
export function DetailError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const qc = useQueryClient();
  const forbidden = isForbidden(error);
  useEffect(() => {
    if (forbidden) void qc.invalidateQueries({ queryKey: SESSION_KEY });
  }, [forbidden, qc]);
  return forbidden ? <Forbidden /> : <ErrorState error={error} onRetry={onRetry} />;
}

/** ID 查询框：与网址同步（参数变化时重新挂载），格式不对时提示且不查询（CR 第二批 A-04） */
export function IdSearch({
  value,
  placeholder,
  onChange,
  width = 300,
  enterButton,
}: {
  value?: string;
  placeholder: string;
  onChange: (v: string | undefined) => void;
  width?: number;
  enterButton?: string;
}) {
  // 校验状态放在按网址值重挂载的子组件里：网址切换后输入值与错误提示一起重置（CR 第二批 R2-A01）
  return (
    <IdSearchField
      key={value ?? ''}
      value={value}
      placeholder={placeholder}
      onChange={onChange}
      width={width}
      enterButton={enterButton}
    />
  );
}

function IdSearchField({
  value,
  placeholder,
  onChange,
  width,
  enterButton,
}: {
  value?: string;
  placeholder: string;
  onChange: (v: string | undefined) => void;
  width: number;
  enterButton?: string;
}) {
  const [invalid, setInvalid] = useState(false);
  return (
    <Flex vertical gap={2}>
      <Input.Search
        allowClear
        placeholder={placeholder}
        aria-label={placeholder}
        aria-invalid={invalid}
        defaultValue={value}
        style={{ width }}
        enterButton={enterButton}
        status={invalid ? 'error' : undefined}
        onSearch={(v) => {
          const t = v.trim();
          const ok = !t || UUID_RE.test(t);
          setInvalid(!ok);
          if (ok) onChange(t || undefined);
        }}
      />
      {invalid && (
        <Typography.Text type="danger" role="alert" style={{ fontSize: 12 }}>
          请填写正确的 ID
        </Typography.Text>
      )}
    </Flex>
  );
}

interface FormHandle<V> {
  validate: () => Promise<V>;
}

/** 每次打开一个独立的表单实例（按打开次数挂载）：上一次的输入、错误与业务键不会带到新的操作 */
function ReasonForm<V extends object>({
  ref,
  initialValues,
  description,
  children,
  reasonLabel,
  error,
  onEdit,
}: {
  ref: React.Ref<FormHandle<V>>;
  initialValues?: Partial<V>;
  description?: ReactNode;
  children?: ReactNode;
  reasonLabel: string;
  error: string | null;
  onEdit: () => void;
}) {
  const [form] = Form.useForm<V>();
  useImperativeHandle(ref, () => ({ validate: () => form.validateFields() }), [form]);
  return (
    <Form
      form={form}
      layout="vertical"
      initialValues={initialValues as never}
      onValuesChange={onEdit}
    >
      {description && <div style={{ marginBottom: 16 }}>{description}</div>}
      {children}
      <Form.Item
        name="reason"
        label={reasonLabel}
        rules={reasonRules}
        extra={`必填，${ADMIN_REASON_MIN}–${ADMIN_REASON_MAX} 个字符，记入审计`}
      >
        <Input.TextArea rows={3} maxLength={ADMIN_REASON_MAX} showCount />
      </Form.Item>
      {error && <Alert type="error" showIcon title={error} data-testid="admin-action-error" />}
    </Form>
  );
}

/**
 * 管理写操作弹窗（18 REQ-001）：理由必填（5–500 字符），可附加其他字段。
 * 提交失败时保留弹窗与已填内容并显示错误；成功后关闭。同步提交锁防双击（CR 第二批 A-02）。
 */
export function ReasonModal<T extends object = object>({
  open,
  title,
  okText = '确认',
  danger,
  reasonLabel = '理由',
  description,
  children,
  initialValues,
  blocked = null,
  waiting = false,
  onClose,
  onSubmit,
}: {
  open: boolean;
  title: string;
  okText?: string;
  danger?: boolean;
  reasonLabel?: string;
  description?: ReactNode;
  /** 附加字段（Form.Item） */
  children?: ReactNode;
  initialValues?: Partial<T>;
  /**
   * 操作当前不可执行的原因（详情不可用、对象已变化、状态不再适用）：显示提示并禁用确认；
   * 提交时按最新值再检查一次（CR 第二批 R2-I02）
   */
  blocked?: string | null;
  /** 操作对象的数据正在刷新：暂不允许确认 */
  waiting?: boolean;
  onClose: () => void;
  onSubmit: (values: T & { reason: string }) => Promise<unknown>;
}) {
  const formRef = useRef<FormHandle<T & { reason: string }>>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 同步提交锁：校验是异步的，双击时 busy 状态尚未生效
  const inFlight = useRef(false);
  // 打开次数：在渲染时按打开状态的变化调整（不等 effect），表单在显示前就重新挂载
  const [session, setSession] = useState(0);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setSession((n) => n + 1);
      setError(null);
    }
  }

  // 校验是异步的：提交前读取最新的可执行状态，而不是点击时闭包里的值
  const guard = useRef({ open, blocked, waiting });
  useEffect(() => {
    guard.current = { open, blocked, waiting };
  }, [open, blocked, waiting]);
  const checkGuard = () => {
    const g = guard.current;
    // 已关闭（关闭动画期间节点仍在）：不提交
    if (!g.open) return false;
    if (g.blocked) setError(g.blocked);
    else if (g.waiting) setError('数据正在刷新，请稍后再提交');
    return !g.blocked && !g.waiting;
  };

  const submit = async () => {
    if (inFlight.current || !formRef.current) return;
    if (!checkGuard()) return;
    inFlight.current = true;
    try {
      const values = await formRef.current.validate().catch(() => null);
      if (!values || !checkGuard()) return;
      setBusy(true);
      setError(null);
      try {
        await onSubmit({ ...values, reason: values.reason.trim() });
        onClose();
      } catch (e) {
        setError(errorText(e));
      } finally {
        setBusy(false);
      }
    } finally {
      inFlight.current = false;
    }
  };

  return (
    <Modal
      open={open}
      title={title}
      okText={okText}
      cancelText="取消"
      okButtonProps={{ danger, loading: busy, disabled: !busy && (!!blocked || waiting) }}
      onOk={() => void submit()}
      onCancel={() => !busy && onClose()}
      destroyOnHidden
      maskClosable={false}
    >
      <ReasonForm<T & { reason: string }>
        key={session}
        ref={formRef}
        initialValues={initialValues as Partial<T & { reason: string }>}
        description={
          (description || blocked) && (
            <Flex vertical gap={8}>
              {description}
              {blocked && (
                <Alert type="warning" showIcon title={blocked} data-testid="admin-action-blocked" />
              )}
            </Flex>
          )
        }
        reasonLabel={reasonLabel}
        error={error}
        onEdit={() => error && setError(null)}
      >
        {children}
      </ReasonForm>
    </Modal>
  );
}

/** 在网址查询参数中读写筛选条件（刷新与分享保持一致） */
export function useFilterParams() {
  const [params, setParams] = useSearchParams();
  const set = (patch: Record<string, string | undefined>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) {
          if (v) next.set(k, v);
          else next.delete(k);
        }
        return next;
      },
      { replace: true },
    );
  return [params, set] as const;
}

/** 弹窗目标：null 表示关闭 */
export function useDialog<T>() {
  const [target, setTarget] = useState<T | null>(null);
  return { target, open: (t: T) => setTarget(t), close: () => setTarget(null) };
}
