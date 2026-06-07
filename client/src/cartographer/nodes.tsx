import { memo } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { motion } from 'motion/react';

// Shared payload carried on every React Flow node. Cartographer.tsx builds these.
export interface CartoNodeData {
  label: string;
  kind: string; // graph_node.kind: 'module' | 'file' | 'service' | 'symbol' ...
  lang?: string;
  domain?: string;
  loc: number;
  // Color of the agent/session that last touched this node (for the ring).
  actorColor?: string;
  actorName?: string;
  // True when updatedAt is within the pulse window — drives the glow animation.
  pulsing: boolean;
  // Monotonic token that changes on every update; used as the motion key so the
  // pulse re-fires even on back-to-back edits.
  pulseKey: number;
  // True when a remote cursor is currently focused on this node.
  focused?: boolean;
  [key: string]: unknown;
}

const LANG_TINT: Record<string, string> = {
  ts: '#3aa1ff',
  tsx: '#3aa1ff',
  js: '#e6c34a',
  jsx: '#e6c34a',
  py: '#5aa66b',
  rs: '#d98c52',
  go: '#56c7d6',
  json: '#9a8fb0',
  css: '#c678dd',
  html: '#e06c5a',
  md: '#7d8590',
};

function tintFor(lang?: string): string {
  if (!lang) return '#7d8590';
  return LANG_TINT[lang.toLowerCase()] ?? '#7d8590';
}

// Distinct, vibrant colours for the Louvain domain clusters so the map reads as
// coloured "regions" of the architecture rather than one monochrome blob.
const DOMAIN_PALETTE = [
  '#3aa1ff', '#c678dd', '#5aa66b', '#e6c34a', '#e06c5a', '#56c7d6',
  '#d98c52', '#b08cff', '#e86fa8', '#7ec699', '#f0a35e', '#6fb1e8',
  '#d56fd5', '#8fd16f', '#ffb74d', '#64d8cb',
];
function domainTint(domain?: string): string | undefined {
  if (!domain) return undefined;
  const m = /cluster-(\d+)/i.exec(domain);
  const idx = m
    ? parseInt(m[1], 10)
    : [...domain].reduce((a, c) => a + c.charCodeAt(0), 0);
  return DOMAIN_PALETTE[idx % DOMAIN_PALETTE.length];
}

// The pulse glow shell. Re-mounts (via key) on each edit so the ring re-fires.
function Pulse({
  active,
  color,
  pulseKey,
}: {
  active: boolean;
  color: string;
  pulseKey: number;
}) {
  if (!active) return null;
  return (
    <motion.span
      key={pulseKey}
      className="carto-pulse"
      style={{ boxShadow: `0 0 0 2px ${color}` }}
      initial={{ opacity: 0.85, scale: 1 }}
      animate={{ opacity: 0, scale: 1.35 }}
      transition={{ duration: 1.4, ease: 'easeOut' }}
    />
  );
}

function BaseNode({
  data,
  className,
  accent,
}: {
  data: CartoNodeData;
  className: string;
  accent: string;
}) {
  // Prefer the domain-cluster colour so the map shows coloured regions; fall
  // back to the per-kind / language accent before any clustering has run.
  const accentColor = domainTint(data.domain) ?? accent;
  const ring = data.actorColor ?? accentColor;
  return (
    <div
      className={`carto-node ${className}${data.focused ? ' is-focused' : ''}`}
      style={
        {
          '--carto-accent': accentColor,
          '--carto-ring': ring,
        } as React.CSSProperties
      }
      title={data.actorName ? `last edited by ${data.actorName}` : data.label}
    >
      <Pulse active={data.pulsing} color={ring} pulseKey={data.pulseKey} />
      <Handle type="target" position={Position.Left} className="carto-handle" />
      <span className="carto-node__dot" style={{ background: accentColor }} />
      <div className="carto-node__body">
        <div className="carto-node__label">{data.label}</div>
        <div className="carto-node__meta">
          {data.lang ? <span className="carto-tag">{data.lang}</span> : null}
          {data.domain ? (
            <span className="carto-tag carto-tag--domain">{data.domain}</span>
          ) : null}
          {data.loc > 0 ? (
            <span className="carto-node__loc">{data.loc} loc</span>
          ) : null}
        </div>
      </div>
      <Handle type="source" position={Position.Right} className="carto-handle" />
    </div>
  );
}

// A module / directory container — the structural backbone of the map.
export const ModuleNode = memo(function ModuleNode({ data }: NodeProps) {
  const d = data as CartoNodeData;
  return <BaseNode data={d} className="carto-node--module" accent="#b08cff" />;
});

// A source file. Tinted by language.
export const FileNode = memo(function FileNode({ data }: NodeProps) {
  const d = data as CartoNodeData;
  return (
    <BaseNode data={d} className="carto-node--file" accent={tintFor(d.lang)} />
  );
});

// A service / external boundary (db, http, queue, etc).
export const ServiceNode = memo(function ServiceNode({ data }: NodeProps) {
  const d = data as CartoNodeData;
  return <BaseNode data={d} className="carto-node--service" accent="#56c7d6" />;
});

// A leaf symbol (function / class). Smaller, dimmer.
export const SymbolNode = memo(function SymbolNode({ data }: NodeProps) {
  const d = data as CartoNodeData;
  return (
    <BaseNode data={d} className="carto-node--symbol" accent={tintFor(d.lang)} />
  );
});

export const nodeTypes = {
  module: ModuleNode,
  file: FileNode,
  service: ServiceNode,
  symbol: SymbolNode,
};

// Map an arbitrary graph_node.kind to one of our registered React Flow types.
export function nodeTypeForKind(kind: string): keyof typeof nodeTypes {
  const k = kind.toLowerCase();
  if (k === 'module' || k === 'dir' || k === 'directory' || k === 'package')
    return 'module';
  if (k === 'service' || k === 'external' || k === 'db' || k === 'api')
    return 'service';
  if (k === 'symbol' || k === 'function' || k === 'class' || k === 'method')
    return 'symbol';
  return 'file';
}
