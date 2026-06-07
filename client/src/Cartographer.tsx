import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  useReactFlow,
  type Edge,
  type Node,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { AnimatePresence, motion } from 'motion/react';
import { useSpacetimeDB } from 'spacetimedb/react';
import { useCartographerGraph } from './cartographer/useCartographerGraph';
import { useElkLayout } from './cartographer/useElkLayout';
import {
  nodeTypes,
  nodeTypeForKind,
  type CartoNodeData,
} from './cartographer/nodes';
import { CursorOverlay } from './cartographer/CursorOverlay';
import { NarrationQueue } from './cartographer/NarrationQueue';
import type { ChangeEvent, GraphNode } from './module_bindings/types';
import { PULSE_WINDOW_MS } from './config';

// Convert a SpacetimeDB timestamp (which exposes microsToUNIXEpoch as bigint)
// to JS epoch millis. Falls back gracefully if the shape differs.
function tsToMillis(ts: unknown): number {
  if (ts == null) return 0;
  const anyTs = ts as { microsToUNIXEpoch?: bigint; toDate?: () => Date };
  if (typeof anyTs.microsToUNIXEpoch === 'bigint') {
    return Number(anyTs.microsToUNIXEpoch / 1000n);
  }
  if (typeof anyTs.toDate === 'function') {
    return anyTs.toDate().getTime();
  }
  const n = Number(ts as number);
  return Number.isFinite(n) ? n : 0;
}

function relTime(ms: number, now: number): string {
  const d = Math.max(0, now - ms);
  if (d < 1500) return 'now';
  if (d < 60_000) return `${Math.round(d / 1000)}s`;
  if (d < 3_600_000) return `${Math.round(d / 60_000)}m`;
  return `${Math.round(d / 3_600_000)}h`;
}

function CartographerInner() {
  const conn = useSpacetimeDB();
  const { ready, project, sessions, nodes, edges, events, cursors } =
    useCartographerGraph();

  const positions = useElkLayout(nodes, edges);

  // The `fitView` prop only fires on first mount — before elk has positioned
  // anything — so it fits origin-stacked nodes. Re-fit once the first real
  // layout lands so the map opens framed to the whole constellation. We fit only
  // once (not on every edit) so live updates don't jerk the camera around.
  const { fitView } = useReactFlow();
  const didInitialFit = useRef(false);
  useEffect(() => {
    if (didInitialFit.current) return;
    if (Object.keys(positions).length === 0) return;
    didInitialFit.current = true;
    const id = setTimeout(() => {
      void fitView({ padding: 0.16, duration: 700 });
    }, 90);
    return () => clearTimeout(id);
  }, [positions, fitView]);

  // Drives "now" so relative times + pulse decay re-render every second.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  // ---- Narration: FIFO audio playback of change_event.audioUrl ------------
  const [narrState, setNarrState] = useState({
    playing: false,
    pending: 0,
    unlocked: false,
  });
  const narrationRef = useRef<NarrationQueue | null>(null);
  if (!narrationRef.current) {
    narrationRef.current = new NarrationQueue({ onState: setNarrState });
  }
  const [muted, setMuted] = useState(false);

  // First user gesture unlocks audio autoplay.
  useEffect(() => {
    const q = narrationRef.current!;
    const handler = () => q.unlock();
    window.addEventListener('pointerdown', handler, { once: true });
    window.addEventListener('keydown', handler, { once: true });
    return () => {
      window.removeEventListener('pointerdown', handler);
      window.removeEventListener('keydown', handler);
    };
  }, []);

  useEffect(() => () => narrationRef.current?.dispose(), []);

  // Prime the backlog (don't replay old audio), then enqueue new clips in order.
  const primedRef = useRef(false);
  useEffect(() => {
    const q = narrationRef.current!;
    if (!ready) return;
    const ordered = [...events].sort((a, b) =>
      a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0
    );
    if (!primedRef.current) {
      for (const ev of ordered) q.prime(ev.id.toString());
      primedRef.current = true;
      return;
    }
    for (const ev of ordered) q.enqueue(ev.id.toString(), ev.audioUrl ?? null);
  }, [events, ready]);

  // ---- Pulse bookkeeping: remember each node's last seen updatedAt -------
  // When a node's updatedAt advances we bump a pulseKey so the ring re-fires.
  const pulseKeysRef = useRef<Map<string, number>>(new Map());
  const lastSeenRef = useRef<Map<string, number>>(new Map());
  for (const n of nodes) {
    const u = tsToMillis(n.updatedAt);
    const prev = lastSeenRef.current.get(n.nodeKey);
    if (prev === undefined) {
      lastSeenRef.current.set(n.nodeKey, u);
      pulseKeysRef.current.set(n.nodeKey, 0);
    } else if (u > prev) {
      lastSeenRef.current.set(n.nodeKey, u);
      pulseKeysRef.current.set(
        n.nodeKey,
        (pulseKeysRef.current.get(n.nodeKey) ?? 0) + 1
      );
    }
  }

  // Set of nodeKeys that a remote cursor is currently focused on.
  const focusedKeys = useMemo(() => {
    const s = new Set<string>();
    for (const c of cursors) if (c.activeNodeKey) s.add(c.activeNodeKey);
    return s;
  }, [cursors]);

  // ---- Build React Flow nodes from graph_node + elk positions ------------
  const rfNodes: Node<CartoNodeData>[] = useMemo(() => {
    return nodes.map((n: GraphNode) => {
      const updated = tsToMillis(n.updatedAt);
      const pulsing = now - updated < PULSE_WINDOW_MS;
      const actorColor = colorForActor(sessions, n.lastEditedBy);
      const actorName = nameForActor(sessions, n.lastEditedBy);
      const pos = positions[n.nodeKey] ??
        (n.x || n.y ? { x: n.x, y: n.y } : { x: 0, y: 0 });
      return {
        id: n.nodeKey,
        type: nodeTypeForKind(n.kind),
        position: pos,
        data: {
          label: n.label,
          kind: n.kind,
          lang: n.lang ?? undefined,
          domain: n.domain ?? undefined,
          loc: n.loc,
          actorColor,
          actorName,
          pulsing,
          pulseKey: pulseKeysRef.current.get(n.nodeKey) ?? 0,
          focused: focusedKeys.has(n.nodeKey),
        },
        draggable: true,
      };
    });
    // pulseKeysRef/lastSeenRef are mutable refs read above; `now` & positions cover refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodes, positions, now, sessions, focusedKeys]);

  // ---- Build React Flow edges from graph_edge ----------------------------
  const rfEdges: Edge[] = useMemo(() => {
    return edges.map((e) => {
      const recentSrc = nodes.find((n) => n.nodeKey === e.srcKey);
      const hot =
        recentSrc && now - tsToMillis(recentSrc.updatedAt) < PULSE_WINDOW_MS;
      return {
        id: e.edgeKey,
        source: e.srcKey,
        target: e.dstKey,
        animated: !!hot,
        type: 'default',
        className: `carto-edge carto-edge--${e.kind.toLowerCase()}`,
        data: { kind: e.kind },
      };
    });
  }, [edges, nodes, now]);

  const structuralCount = useMemo(
    () => nodes.length + edges.length,
    [nodes.length, edges.length]
  );

  return (
    <div className="carto-root">
      <div className="carto-canvas">
        <ReactFlow
          nodes={rfNodes}
          edges={rfEdges}
          nodeTypes={nodeTypes}
          fitView
          minZoom={0.15}
          maxZoom={2.5}
          proOptions={{ hideAttribution: true }}
          defaultEdgeOptions={{ type: 'default' }}
          nodesDraggable
          elementsSelectable
        >
          <Background
            variant={BackgroundVariant.Dots}
            gap={26}
            size={1}
            color="#2a2f37"
          />
          <Controls showInteractive={false} className="carto-controls" />
          <MiniMap
            pannable
            zoomable
            className="carto-minimap"
            maskColor="rgba(15,17,21,0.78)"
            nodeColor={(n) => miniMapColor(n.type)}
          />
        </ReactFlow>
        <CursorOverlay cursors={cursors} positions={positions} />
      </div>

      <Sidebar
        connected={conn.isActive}
        ready={ready}
        projectName={project?.name}
        rootPath={project?.rootPath}
        nodeCount={nodes.length}
        edgeCount={edges.length}
        structuralCount={structuralCount}
        sessions={sessions}
        events={events}
        cursors={cursors}
        now={now}
        narrState={narrState}
        muted={muted}
        onToggleMute={() => {
          const next = !muted;
          setMuted(next);
          narrationRef.current?.setMuted(next);
        }}
      />
    </div>
  );
}

// --------------------------------------------------------------------------
// Sidebar: identity strip, legend, live activity ticker, presence.
// --------------------------------------------------------------------------
function Sidebar(props: {
  connected: boolean;
  ready: boolean;
  projectName?: string;
  rootPath?: string;
  nodeCount: number;
  edgeCount: number;
  structuralCount: number;
  sessions: readonly { id: bigint; label: string; color: string; online: boolean; kind: string; model?: string }[];
  events: ChangeEvent[];
  cursors: readonly { sessionId: bigint; label: string; color: string }[];
  now: number;
  narrState: { playing: boolean; pending: number; unlocked: boolean };
  muted: boolean;
  onToggleMute: () => void;
}) {
  const {
    connected,
    ready,
    projectName,
    rootPath,
    nodeCount,
    edgeCount,
    sessions,
    events,
    cursors,
    now,
    narrState,
    muted,
    onToggleMute,
  } = props;

  const ticker = events.slice(0, 40);

  return (
    <aside className="carto-side">
      <header className="carto-side__head">
        <div className="carto-brand">
          <span className="carto-brand__mark" />
          <div>
            <div className="carto-brand__name">Cartographer</div>
            <div className="carto-brand__sub">live architecture map</div>
          </div>
        </div>
        <div className={`carto-status ${connected ? 'is-on' : 'is-off'}`}>
          <span className="carto-status__dot" />
          {connected ? (ready ? 'live' : 'syncing') : 'offline'}
        </div>
      </header>

      <section className="carto-project">
        <div className="carto-project__name">
          {projectName ?? (ready ? 'No project yet' : 'Connecting…')}
        </div>
        {rootPath ? (
          <div className="carto-project__path" title={rootPath}>
            {rootPath}
          </div>
        ) : null}
        <div className="carto-stats">
          <Stat label="nodes" value={nodeCount} />
          <Stat label="edges" value={edgeCount} />
          <Stat label="agents" value={sessions.filter((s) => s.online).length} />
        </div>
      </section>

      <section className="carto-presence">
        <div className="carto-side__title">Presence</div>
        <div className="carto-presence__list">
          {sessions.length === 0 ? (
            <div className="carto-empty">no sessions</div>
          ) : (
            sessions.map((s) => {
              const focusing = cursors.some((c) => c.sessionId === s.id);
              return (
                <div
                  key={s.id.toString()}
                  className={`carto-agent${s.online ? '' : ' is-off'}`}
                >
                  <span
                    className="carto-agent__chip"
                    style={{ background: s.color, boxShadow: `0 0 8px ${s.color}` }}
                  />
                  <span className="carto-agent__name">{s.label}</span>
                  {s.model ? (
                    <span className="carto-agent__model">{s.model}</span>
                  ) : null}
                  {focusing ? <span className="carto-agent__live">●</span> : null}
                </div>
              );
            })
          )}
        </div>
      </section>

      <section className="carto-feed">
        <div className="carto-side__title carto-feed__title">
          <span>Activity</span>
          <button
            className={`carto-mute${muted ? ' is-muted' : ''}`}
            onClick={onToggleMute}
            title={
              narrState.unlocked
                ? muted
                  ? 'Unmute narration'
                  : 'Mute narration'
                : 'Click anywhere to enable narration'
            }
          >
            {muted || !narrState.unlocked ? '🔇' : narrState.playing ? '🔊' : '🔈'}
            {narrState.pending > 0 ? (
              <span className="carto-mute__badge">{narrState.pending}</span>
            ) : null}
          </button>
        </div>
        <div className="carto-feed__list">
          <AnimatePresence initial={false}>
            {ticker.length === 0 ? (
              <div className="carto-empty">waiting for edits…</div>
            ) : (
              ticker.map((ev) => (
                <motion.div
                  key={ev.id.toString()}
                  className="carto-feed__item"
                  initial={{ opacity: 0, x: 14 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.22 }}
                  style={{ '--actor': ev.actorColor } as React.CSSProperties}
                >
                  <span
                    className="carto-feed__bar"
                    style={{ background: ev.actorColor }}
                  />
                  <div className="carto-feed__main">
                    <div className="carto-feed__top">
                      <span className="carto-feed__actor">{ev.actorName}</span>
                      {ev.structural ? (
                        <span className="carto-feed__kind">{ev.kind}</span>
                      ) : null}
                      <span className="carto-feed__time">
                        {relTime(tsToMillis(ev.createdAt), now)}
                      </span>
                    </div>
                    <div className="carto-feed__summary">
                      {ev.narration ?? ev.summary}
                    </div>
                    {ev.diffStat ? (
                      <div className="carto-feed__diff">{ev.diffStat}</div>
                    ) : null}
                  </div>
                </motion.div>
              ))
            )}
          </AnimatePresence>
        </div>
      </section>
    </aside>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="carto-stat">
      <div className="carto-stat__value">{value}</div>
      <div className="carto-stat__label">{label}</div>
    </div>
  );
}

// --------------------------------------------------------------------------
// Helpers to attribute a node to its last editor's session color/name.
// --------------------------------------------------------------------------
function identityHex(id: unknown): string | undefined {
  if (id == null) return undefined;
  const anyId = id as { toHexString?: () => string };
  if (typeof anyId.toHexString === 'function') return anyId.toHexString();
  return String(id);
}

function colorForActor(
  sessions: readonly { identity?: unknown; color: string }[],
  lastEditedBy: unknown
): string | undefined {
  const hex = identityHex(lastEditedBy);
  if (!hex) return undefined;
  const s = sessions.find((x) => identityHex(x.identity) === hex);
  return s?.color;
}

function nameForActor(
  sessions: readonly { identity?: unknown; label: string }[],
  lastEditedBy: unknown
): string | undefined {
  const hex = identityHex(lastEditedBy);
  if (!hex) return undefined;
  const s = sessions.find((x) => identityHex(x.identity) === hex);
  return s?.label;
}

function miniMapColor(type?: string): string {
  switch (type) {
    case 'module':
      return '#b08cff';
    case 'service':
      return '#56c7d6';
    case 'symbol':
      return '#7d8590';
    default:
      return '#3aa1ff';
  }
}

export function Cartographer() {
  return (
    <ReactFlowProvider>
      <CartographerInner />
    </ReactFlowProvider>
  );
}
