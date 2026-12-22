import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isRunTerminal,
  RUN_EVENT_TYPES,
  RUN_TERMINAL_EVENTS,
  type RunEventView,
  type RunStreamEvent,
  type RunView,
  SNAPSHOT_REQUIRED_EVENT,
} from '@agent-studio/contracts';
import { api, API_PREFIX } from '../../lib/api-client';
import { JOBS_KEY } from '../jobs/api';

/** 实时连接状态：connecting 首次连接；open 已连接；reconnecting 中断后重连中；closed 已结束（终态或未订阅）。 */
export type StreamState = 'connecting' | 'open' | 'reconnecting' | 'closed';

const runKey = (id: string | null | undefined) => [...JOBS_KEY, 'run', id] as const;
/** 收到事件后刷新快照的合并间隔 */
const REFRESH_MS = 300;
const MAX_BACKOFF_MS = 15_000;

function toView(e: RunStreamEvent): RunEventView {
  return {
    seq: e.sequence,
    type: e.type,
    payload: { ...e.data, ...(e.nodeId ? { nodeId: e.nodeId } : {}) },
    createdAt: e.timestamp,
  };
}

/**
 * Run 实时详情（14 DES-003，REQ-004.01）：
 * - 先取快照（`GET /runs/:id`），再以 after=lastSeq 订阅 SSE；快照只带最近 500 条（不含 seq 1）时从 after=0 订阅，
 *   由 SSE 补齐更早的历史；按 seq 去重，迟到或重复的事件不会重复显示；
 * - 每收到事件就合并刷新快照：页面状态始终以数据库快照为准，终态不会因迟到事件回退；
 * - 断线：浏览器自动带 Last-Event-ID 重连；被服务端拒绝（关闭）时按退避手动重连；期间显示“连接中断，正在重连”，并退回轮询；
 * - snapshot.required（序号早于保留窗口）：重新取快照后从新的 lastSeq 订阅；
 * - 收到终态事件、或快照已是终态（且历史完整）时关闭连接。
 */
export function useLiveRun(runId: string | null | undefined, jobId?: string) {
  const qc = useQueryClient();
  const [stream, setStream] = useState<StreamState>('closed');
  const [live, setLive] = useState<RunEventView[]>([]);
  const run = useQuery({
    queryKey: runKey(runId),
    queryFn: () => api.get<RunView>(`/runs/${encodeURIComponent(runId!)}`),
    enabled: !!runId,
    retry: false,
    // 实时连接正常时不轮询；连接中断或未订阅且未终态时每 3 秒刷新兜底
    refetchInterval: (q) =>
      q.state.data && !isRunTerminal(q.state.data.status) && stream !== 'open' ? 3000 : false,
  });

  const lastSeq = useRef(0);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refresh = useCallback(() => {
    if (refreshTimer.current) return;
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null;
      void qc.invalidateQueries({ queryKey: runKey(runId) });
      if (jobId) void qc.invalidateQueries({ queryKey: [...JOBS_KEY, 'detail', jobId] });
      void qc.invalidateQueries({ queryKey: [...JOBS_KEY, 'list'] });
      void qc.invalidateQueries({ queryKey: ['credits'] });
    }, REFRESH_MS);
  }, [qc, runId, jobId]);

  const loaded = run.data !== undefined;
  const terminalAtLoad = run.data ? isRunTerminal(run.data.status) : false;
  const snapshotLastSeq = run.data?.lastSeq ?? 0;
  // 快照事件是否从第 1 条开始（否则更早的历史需要由 SSE 补齐）
  const snapshotComplete = (run.data?.events[0]?.seq ?? 1) <= 1;

  useEffect(() => {
    setLive([]);
    lastSeq.current = 0;
  }, [runId]);

  useEffect(() => {
    // 终态 Run 不再订阅实时事件；但快照不含更早的历史（超过 500 条）且尚未补齐时，仍从头订阅一次，
    // 服务端回放到终态事件后关闭连接（CR 第 2 轮 I-03）
    if (
      !runId ||
      !loaded ||
      (terminalAtLoad && (snapshotComplete || lastSeq.current >= snapshotLastSeq))
    ) {
      setStream('closed');
      return;
    }
    if (snapshotComplete) lastSeq.current = Math.max(lastSeq.current, snapshotLastSeq);
    let es: EventSource | null = null;
    let disposed = false;
    let terminalSeen = false;
    let attempt = 0;
    let retry: ReturnType<typeof setTimeout> | null = null;

    const onEvent = (msg: MessageEvent<string>) => {
      if (disposed) return;
      let e: RunStreamEvent;
      try {
        e = JSON.parse(msg.data) as RunStreamEvent;
      } catch {
        return;
      }
      attempt = 0;
      if (e.sequence <= lastSeq.current) return;
      lastSeq.current = e.sequence;
      setLive((prev) => [...prev, toView(e)]);
      if (RUN_TERMINAL_EVENTS.includes(e.type)) terminalSeen = true;
      refresh();
    };
    const connect = () => {
      if (disposed) return;
      es = new EventSource(
        `${API_PREFIX}/runs/${encodeURIComponent(runId)}/events?after=${lastSeq.current}`,
        { withCredentials: true },
      );
      es.onopen = () => setStream('open');
      for (const t of RUN_EVENT_TYPES) es.addEventListener(t, onEvent as EventListener);
      es.addEventListener(SNAPSHOT_REQUIRED_EVENT, () => {
        es?.close();
        void qc
          .fetchQuery({
            queryKey: runKey(runId),
            queryFn: () => api.get<RunView>(`/runs/${encodeURIComponent(runId)}`),
          })
          .then((snap) => {
            if (disposed) return;
            setLive([]);
            lastSeq.current = snap.lastSeq;
            if (isRunTerminal(snap.status)) setStream('closed');
            else connect();
          })
          .catch(() => {
            if (!disposed) schedule();
          });
      });
      es.onerror = () => {
        if (disposed) return;
        if (terminalSeen) {
          // 终态已送达：服务端关闭连接属于正常结束，不再重连
          es?.close();
          setStream('closed');
          refresh();
          return;
        }
        setStream('reconnecting');
        // 浏览器仍在自动重连（CONNECTING）时交给它；已关闭（HTTP 错误等）时按退避手动重连
        if (es?.readyState === EventSource.CLOSED) schedule();
      };
    };
    const schedule = () => {
      if (disposed || retry) return;
      const wait = Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS);
      attempt += 1;
      retry = setTimeout(() => {
        retry = null;
        // 重连前刷新快照：期间若已终态则不再订阅
        void qc
          .fetchQuery({
            queryKey: runKey(runId),
            queryFn: () => api.get<RunView>(`/runs/${encodeURIComponent(runId)}`),
          })
          .then((snap) => {
            if (disposed) return;
            if (isRunTerminal(snap.status) && snap.lastSeq <= lastSeq.current) setStream('closed');
            else connect();
          })
          .catch(() => {
            if (!disposed) schedule();
          });
      }, wait);
    };

    setStream('connecting');
    connect();
    return () => {
      disposed = true;
      if (retry) clearTimeout(retry);
      if (refreshTimer.current) {
        clearTimeout(refreshTimer.current);
        refreshTimer.current = null;
      }
      es?.close();
    };
    // 只在 Run 切换、首次加载完成时建立连接；快照刷新不重建连接
  }, [runId, loaded, terminalAtLoad]);

  useEffect(
    () => () => {
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    },
    [],
  );

  // 快照里的事件与实时事件按 seq 合并去重
  const events = useMemo(() => {
    const bySeq = new Map<number, RunEventView>();
    for (const e of run.data?.events ?? []) bySeq.set(e.seq, e);
    for (const e of live) if (!bySeq.has(e.seq)) bySeq.set(e.seq, e);
    return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  }, [run.data?.events, live]);

  return { run, events, stream };
}
