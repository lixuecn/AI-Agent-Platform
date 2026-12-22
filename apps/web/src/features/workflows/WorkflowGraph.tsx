import '@xyflow/react/dist/style.css';
import {
  Background,
  Controls,
  type Edge,
  Handle,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
} from '@xyflow/react';
import { theme, Typography } from 'antd';
import { useMemo } from 'react';
import { isAgentNode, type NodeRunStatus, type WorkflowDefinition } from '@agent-studio/contracts';
import { NODE_STATUS_LABELS } from '../jobs/labels';

export interface GraphNodeState {
  status: NodeRunStatus;
  /** 调用已成功、产物入库中 */
  processing?: boolean;
  /** 调用结果不明（等待核对） */
  unknown?: boolean;
}

type AgentData = {
  label: string;
  capability: string;
  required: boolean;
  state?: GraphNodeState;
  selected: boolean;
};
type StructData = { kind: 'start' | 'end' | 'parallel' | 'merge' };

const STRUCT_LABELS: Record<StructData['kind'], string> = {
  start: '开始',
  end: '结束',
  parallel: '并行',
  merge: '汇聚',
};

/** 状态颜色：等待灰、执行中蓝、成功绿、失败红、跳过/取消虚线灰 */
function colorsOf(
  s: GraphNodeState | undefined,
  token: ReturnType<typeof theme.useToken>['token'],
): { border: string; bg: string; dashed: boolean } {
  if (s?.unknown) return { border: token.colorWarning, bg: token.colorWarningBg, dashed: false };
  switch (s?.status) {
    case 'READY':
    case 'RUNNING':
    case 'WAITING_EXTERNAL':
      return { border: token.colorPrimary, bg: token.colorPrimaryBg, dashed: false };
    case 'SUCCEEDED':
      return { border: token.colorSuccess, bg: token.colorSuccessBg, dashed: false };
    case 'FAILED':
      return { border: token.colorError, bg: token.colorErrorBg, dashed: false };
    case 'SKIPPED':
    case 'CANCELLED':
      return { border: token.colorBorder, bg: token.colorFillTertiary, dashed: true };
    default:
      return { border: token.colorBorder, bg: token.colorBgContainer, dashed: false };
  }
}

function statusText(s: GraphNodeState | undefined): string | null {
  if (!s) return null;
  if (s.unknown) return '状态不明';
  if (s.processing) return '产物处理中';
  return NODE_STATUS_LABELS[s.status];
}

function AgentNode({ id, data }: NodeProps<Node<AgentData>>) {
  const { token } = theme.useToken();
  const c = colorsOf(data.state, token);
  const text = statusText(data.state);
  const running = data.state && ['RUNNING', 'WAITING_EXTERNAL'].includes(data.state.status);
  return (
    <div
      data-testid={`wf-node-${id}`}
      data-status={data.state?.status ?? ''}
      className={running ? 'wf-node-running' : undefined}
      style={{
        width: 180,
        padding: '8px 12px',
        borderRadius: 8,
        border: `${data.selected ? 2 : 1}px ${c.dashed ? 'dashed' : 'solid'} ${c.border}`,
        background: c.bg,
        boxShadow: data.selected ? token.boxShadowSecondary : undefined,
        cursor: 'pointer',
      }}
    >
      <Handle type="target" position={Position.Top} isConnectable={false} />
      <Typography.Text strong ellipsis style={{ display: 'block' }}>
        {data.label}
        {!data.required && (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {' '}
            （可选）
          </Typography.Text>
        )}
      </Typography.Text>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {data.capability}
      </Typography.Text>
      {text && (
        <div style={{ fontSize: 12, color: c.border }} data-testid={`wf-node-status-${id}`}>
          {text}
        </div>
      )}
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
    </div>
  );
}

function StructNode({ id, data }: NodeProps<Node<StructData>>) {
  const { token } = theme.useToken();
  return (
    <div
      data-testid={`wf-node-${id}`}
      style={{
        padding: '2px 12px',
        borderRadius: 12,
        border: `1px solid ${token.colorBorder}`,
        background: token.colorFillQuaternary,
        fontSize: 12,
      }}
    >
      {data.kind !== 'start' && (
        <Handle type="target" position={Position.Top} isConnectable={false} />
      )}
      {STRUCT_LABELS[data.kind]}
      {data.kind !== 'end' && (
        <Handle type="source" position={Position.Bottom} isConnectable={false} />
      )}
    </div>
  );
}

const NODE_TYPES = { agent: AgentNode, struct: StructNode };

/**
 * 只读工作流图（15 REQ-005）：按定义里的坐标布局；可传入节点运行状态着色，点击服务节点回调。
 * 不可拖动、不可连线、不可删除（P0 不开放编辑）。
 */
export function WorkflowGraph({
  definition,
  states,
  capabilityNames,
  subtitles,
  selected,
  onSelect,
  height,
}: {
  definition: WorkflowDefinition;
  states?: Record<string, GraphNodeState>;
  capabilityNames?: Record<string, string>;
  /** 按节点覆盖副标题（运行图显示执行的服务） */
  subtitles?: Record<string, string>;
  selected?: string | null;
  onSelect?: (nodeId: string) => void;
  height?: number;
}) {
  const { token } = theme.useToken();
  const nodes = useMemo<Node[]>(
    () =>
      definition.nodes.map((n) =>
        isAgentNode(n)
          ? {
              id: n.id,
              type: 'agent',
              position: n.position,
              data: {
                label: n.data.label ?? n.id,
                capability:
                  subtitles?.[n.id] ??
                  capabilityNames?.[n.data.capabilityId] ??
                  n.data.capabilityId,
                required: n.data.required !== false,
                state: states?.[n.id],
                selected: selected === n.id,
              } satisfies AgentData,
            }
          : {
              id: n.id,
              type: 'struct',
              position: { x: n.position.x + 60, y: n.position.y },
              data: { kind: n.type as StructData['kind'] } satisfies StructData,
            },
      ),
    [definition, states, capabilityNames, subtitles, selected],
  );
  const edges = useMemo<Edge[]>(
    () =>
      definition.edges.map((e) => {
        const src = states?.[e.source]?.status;
        const dst = states?.[e.target]?.status;
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          animated: src === 'SUCCEEDED' && (dst === 'RUNNING' || dst === 'WAITING_EXTERNAL'),
          style: src === 'SUCCEEDED' ? { stroke: token.colorSuccess } : undefined,
        };
      }),
    [definition, states, token.colorSuccess],
  );
  const maxY = Math.max(0, ...definition.nodes.map((n) => n.position.y));
  return (
    <div
      data-testid="workflow-graph"
      style={{
        height: height ?? Math.max(280, maxY + 140),
        border: `1px solid ${token.colorBorderSecondary}`,
        borderRadius: 8,
      }}
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        fitView
        fitViewOptions={{ padding: 0.15 }}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        deleteKeyCode={null}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_, n) => {
          if (n.type === 'agent') onSelect?.(n.id);
        }}
      >
        <Background gap={16} size={1} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}
