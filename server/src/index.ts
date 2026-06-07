// Cartographer — live architecture map for AI-agent coding sessions.
// SpacetimeDB module: the evolving system graph IS the database state. An ingestor
// (a SpacetimeDB client, fed by Claude Code hooks + tree-sitter) mutates nodes /
// edges / change_events through reducers; every client renders the live map purely
// from subscriptions. Reducers are deterministic (no network/clock/random except
// ctx) — all parsing, git, LLM and TTS happen in the ingestor/narrator clients.

import { schema, table, t, SenderError } from 'spacetimedb/server';
import { ScheduleAt } from 'spacetimedb';

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

const project = table(
  { name: 'project', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    rootPath: t.string().index('btree'),
    name: t.string(),
    createdBy: t.identity(),
    createdAt: t.timestamp(),
    lastSeq: t.u64(), // denormalized monotonic counter for deterministic event order
  }
);

const session = table(
  { name: 'session', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    projectId: t.u64().index('btree'),
    identity: t.identity(),
    kind: t.string(), // 'claude' | 'codex' | 'human'
    label: t.string(),
    model: t.option(t.string()),
    color: t.string(),
    online: t.bool(),
    startedAt: t.timestamp(),
  }
);

const graphNode = table(
  {
    name: 'graph_node',
    public: true,
    indexes: [{ accessor: 'by_project_key', algorithm: 'btree', columns: ['projectId', 'nodeKey'] }],
  },
  {
    id: t.u64().primaryKey().autoInc(),
    projectId: t.u64().index('btree'),
    nodeKey: t.string(), // relpath (file/dir) or 'svc:<domain>' (HLD)
    kind: t.string(), // 'file'|'dir'|'module'|'service'|'external'
    label: t.string(),
    parentKey: t.option(t.string()), // HLD nesting for React Flow groups
    domain: t.option(t.string()), // LLM cluster name
    lang: t.option(t.string()),
    loc: t.i32(), // lines of code -> node size
    x: t.f64(),
    y: t.f64(),
    deleted: t.bool(),
    lastChangeSeq: t.u64(),
    lastEditedBy: t.option(t.identity()),
    updatedAt: t.timestamp(),
  }
);

const graphEdge = table(
  {
    name: 'graph_edge',
    public: true,
    indexes: [{ accessor: 'by_project_edge', algorithm: 'btree', columns: ['projectId', 'edgeKey'] }],
  },
  {
    id: t.u64().primaryKey().autoInc(),
    projectId: t.u64().index('btree'),
    edgeKey: t.string(), // `${src}|${dst}|${kind}`
    srcKey: t.string().index('btree'),
    dstKey: t.string(),
    kind: t.string(), // 'import'|'call'|'dataflow'|'contains'
    weight: t.i32(),
    deleted: t.bool(),
    lastChangeSeq: t.u64(),
    updatedAt: t.timestamp(),
  }
);

const changeEvent = table(
  {
    name: 'change_event',
    public: true,
    indexes: [{ accessor: 'by_project_seq', algorithm: 'btree', columns: ['projectId', 'seq'] }],
  },
  {
    id: t.u64().primaryKey().autoInc(),
    projectId: t.u64().index('btree'),
    sessionId: t.u64().index('btree'),
    seq: t.u64(), // per-project monotonic (reducer-assigned) = total replay order
    kind: t.string(), // 'node_add'|'node_del'|'edge_add'|'edge_del'|'edit'|'rename'|'narration'
    nodeKey: t.option(t.string()),
    edgeKey: t.option(t.string()),
    summary: t.string(),
    diffStat: t.string(), // '+42 -3'
    narration: t.option(t.string()),
    audioUrl: t.option(t.string()),
    structural: t.bool(), // gate narration to structural deltas
    actorName: t.string(),
    actorColor: t.string(),
    createdAt: t.timestamp(),
  }
);

const cursor = table(
  { name: 'cursor', public: true },
  {
    sessionId: t.u64().primaryKey(),
    projectId: t.u64().index('btree'),
    identity: t.identity(),
    label: t.string(),
    color: t.string(),
    activeNodeKey: t.option(t.string()),
    online: t.bool(),
    updatedAt: t.timestamp(),
  }
);

const gcTick = table(
  { name: 'gc_tick', scheduled: (): any => onGcTick },
  {
    scheduledId: t.u64().primaryKey().autoInc(),
    scheduledAt: t.scheduleAt(),
  }
);

const spacetimedb = schema({
  project,
  session,
  graphNode,
  graphEdge,
  changeEvent,
  cursor,
  gcTick,
});
export default spacetimedb;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function findNode(ctx: any, projectId: bigint, nodeKey: string) {
  return [...ctx.db.graphNode.by_project_key.filter([projectId, nodeKey])][0];
}
function findEdge(ctx: any, projectId: bigint, edgeKey: string) {
  return [...ctx.db.graphEdge.by_project_edge.filter([projectId, edgeKey])][0];
}
function bumpSeq(ctx: any, projectId: bigint): bigint {
  const p = ctx.db.project.id.find(projectId);
  if (!p) throw new SenderError('project not found');
  const next = p.lastSeq + 1n;
  ctx.db.project.id.update({ ...p, lastSeq: next });
  return next;
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export const init = spacetimedb.init((ctx) => {
  ctx.db.gcTick.insert({ scheduledId: 0n, scheduledAt: ScheduleAt.interval(30_000_000n) }); // 30s
});

// When a client disconnects, mark its sessions + cursors offline so the live
// presence list and cursor layer don't accumulate ghosts from closed tabs.
export const onDisconnect = spacetimedb.clientDisconnected((ctx) => {
  for (const s of [...ctx.db.session.iter()]) {
    if (s.online && s.identity.equals(ctx.sender)) {
      ctx.db.session.id.update({ ...s, online: false });
    }
  }
  for (const c of [...ctx.db.cursor.iter()]) {
    if (c.online && c.identity.equals(ctx.sender)) {
      ctx.db.cursor.sessionId.update({ ...c, online: false });
    }
  }
});

// ---------------------------------------------------------------------------
// Project + session
// ---------------------------------------------------------------------------

export const createProject = spacetimedb.reducer(
  { rootPath: t.string(), name: t.string() },
  (ctx, { rootPath, name }) => {
    const existing = [...ctx.db.project.rootPath.filter(rootPath)][0];
    if (existing) return; // idempotent: one project per root path
    ctx.db.project.insert({
      id: 0n,
      rootPath,
      name,
      createdBy: ctx.sender,
      createdAt: ctx.timestamp,
      lastSeq: 0n,
    });
  }
);

export const startSession = spacetimedb.reducer(
  { projectId: t.u64(), kind: t.string(), label: t.string(), model: t.option(t.string()), color: t.string() },
  (ctx, { projectId, kind, label, model, color }) => {
    if (!ctx.db.project.id.find(projectId)) throw new SenderError('project not found');
    const existing = [...ctx.db.session.projectId.filter(projectId)].find((s: any) =>
      s.identity.equals(ctx.sender)
    );
    if (existing) {
      ctx.db.session.id.update({ ...existing, kind, label, model, color, online: true });
      return;
    }
    ctx.db.session.insert({
      id: 0n,
      projectId,
      identity: ctx.sender,
      kind,
      label,
      model,
      color,
      online: true,
      startedAt: ctx.timestamp,
    });
  }
);

export const endSession = spacetimedb.reducer({ sessionId: t.u64() }, (ctx, { sessionId }) => {
  const s = ctx.db.session.id.find(sessionId);
  if (s) ctx.db.session.id.update({ ...s, online: false });
  const c = ctx.db.cursor.sessionId.find(sessionId);
  if (c) ctx.db.cursor.sessionId.update({ ...c, online: false });
});

// ---------------------------------------------------------------------------
// Graph mutations (granular — the ingestor computes deltas and calls these)
// ---------------------------------------------------------------------------

export const upsertNode = spacetimedb.reducer(
  {
    projectId: t.u64(),
    nodeKey: t.string(),
    kind: t.string(),
    label: t.string(),
    parentKey: t.option(t.string()),
    lang: t.option(t.string()),
    loc: t.i32(),
    changeSeq: t.u64(),
  },
  (ctx, a) => {
    const f = findNode(ctx, a.projectId, a.nodeKey);
    if (f) {
      ctx.db.graphNode.id.update({
        ...f,
        kind: a.kind,
        label: a.label,
        parentKey: a.parentKey,
        lang: a.lang,
        loc: a.loc,
        deleted: false,
        lastChangeSeq: a.changeSeq,
        lastEditedBy: ctx.sender,
        updatedAt: ctx.timestamp,
      });
    } else {
      ctx.db.graphNode.insert({
        id: 0n,
        projectId: a.projectId,
        nodeKey: a.nodeKey,
        kind: a.kind,
        label: a.label,
        parentKey: a.parentKey,
        domain: undefined,
        lang: a.lang,
        loc: a.loc,
        x: 0,
        y: 0,
        deleted: false,
        lastChangeSeq: a.changeSeq,
        lastEditedBy: ctx.sender,
        updatedAt: ctx.timestamp,
      });
    }
  }
);

export const deleteNode = spacetimedb.reducer(
  { projectId: t.u64(), nodeKey: t.string(), changeSeq: t.u64() },
  (ctx, { projectId, nodeKey, changeSeq }) => {
    const f = findNode(ctx, projectId, nodeKey);
    if (f) ctx.db.graphNode.id.update({ ...f, deleted: true, lastChangeSeq: changeSeq, updatedAt: ctx.timestamp });
    // Cascade: drop edges that reference this node (src lookup is indexed).
    for (const e of [...ctx.db.graphEdge.srcKey.filter(nodeKey)]) {
      if (e.projectId === projectId && !e.deleted) ctx.db.graphEdge.id.update({ ...e, deleted: true });
    }
  }
);

export const upsertEdge = spacetimedb.reducer(
  {
    projectId: t.u64(),
    edgeKey: t.string(),
    srcKey: t.string(),
    dstKey: t.string(),
    kind: t.string(),
    weight: t.i32(),
    changeSeq: t.u64(),
  },
  (ctx, a) => {
    const e = findEdge(ctx, a.projectId, a.edgeKey);
    if (e) {
      ctx.db.graphEdge.id.update({ ...e, weight: a.weight, kind: a.kind, deleted: false, lastChangeSeq: a.changeSeq, updatedAt: ctx.timestamp });
    } else {
      ctx.db.graphEdge.insert({
        id: 0n,
        projectId: a.projectId,
        edgeKey: a.edgeKey,
        srcKey: a.srcKey,
        dstKey: a.dstKey,
        kind: a.kind,
        weight: a.weight,
        deleted: false,
        lastChangeSeq: a.changeSeq,
        updatedAt: ctx.timestamp,
      });
    }
  }
);

export const deleteEdge = spacetimedb.reducer(
  { projectId: t.u64(), edgeKey: t.string(), changeSeq: t.u64() },
  (ctx, { projectId, edgeKey, changeSeq }) => {
    const e = findEdge(ctx, projectId, edgeKey);
    if (e) ctx.db.graphEdge.id.update({ ...e, deleted: true, lastChangeSeq: changeSeq, updatedAt: ctx.timestamp });
  }
);

export const setNodeDomain = spacetimedb.reducer(
  { projectId: t.u64(), nodeKey: t.string(), domain: t.string() },
  (ctx, { projectId, nodeKey, domain }) => {
    const f = findNode(ctx, projectId, nodeKey);
    if (f) ctx.db.graphNode.id.update({ ...f, domain, updatedAt: ctx.timestamp });
  }
);

// Persist a computed layout coordinate (ingestor/client can stabilize positions).
export const setNodePos = spacetimedb.reducer(
  { projectId: t.u64(), nodeKey: t.string(), x: t.f64(), y: t.f64() },
  (ctx, { projectId, nodeKey, x, y }) => {
    const f = findNode(ctx, projectId, nodeKey);
    if (f) ctx.db.graphNode.id.update({ ...f, x, y });
  }
);

// ---------------------------------------------------------------------------
// Change timeline (drives pulses, narration, Remotion replay)
// ---------------------------------------------------------------------------

export const recordChangeEvent = spacetimedb.reducer(
  {
    projectId: t.u64(),
    sessionId: t.u64(),
    kind: t.string(),
    nodeKey: t.option(t.string()),
    edgeKey: t.option(t.string()),
    summary: t.string(),
    diffStat: t.string(),
    structural: t.bool(),
    actorName: t.string(),
    actorColor: t.string(),
  },
  (ctx, a) => {
    const seq = bumpSeq(ctx, a.projectId);
    ctx.db.changeEvent.insert({
      id: 0n,
      projectId: a.projectId,
      sessionId: a.sessionId,
      seq,
      kind: a.kind,
      nodeKey: a.nodeKey,
      edgeKey: a.edgeKey,
      summary: a.summary,
      diffStat: a.diffStat,
      narration: undefined,
      audioUrl: undefined,
      structural: a.structural,
      actorName: a.actorName,
      actorColor: a.actorColor,
      createdAt: ctx.timestamp,
    });
  }
);

export const setNarration = spacetimedb.reducer(
  { changeEventId: t.u64(), narration: t.string() },
  (ctx, { changeEventId, narration }) => {
    const e = ctx.db.changeEvent.id.find(changeEventId);
    if (e) ctx.db.changeEvent.id.update({ ...e, narration });
  }
);

export const setAudioUrl = spacetimedb.reducer(
  { changeEventId: t.u64(), audioUrl: t.string() },
  (ctx, { changeEventId, audioUrl }) => {
    const e = ctx.db.changeEvent.id.find(changeEventId);
    if (e) ctx.db.changeEvent.id.update({ ...e, audioUrl });
  }
);

// ---------------------------------------------------------------------------
// Presence
// ---------------------------------------------------------------------------

export const moveCursor = spacetimedb.reducer(
  { sessionId: t.u64(), projectId: t.u64(), label: t.string(), color: t.string(), activeNodeKey: t.option(t.string()) },
  (ctx, { sessionId, projectId, label, color, activeNodeKey }) => {
    const c = ctx.db.cursor.sessionId.find(sessionId);
    if (c) {
      ctx.db.cursor.sessionId.update({ ...c, projectId, label, color, activeNodeKey, online: true, updatedAt: ctx.timestamp });
    } else {
      ctx.db.cursor.insert({ sessionId, projectId, identity: ctx.sender, label, color, activeNodeKey, online: true, updatedAt: ctx.timestamp });
    }
  }
);

// ---------------------------------------------------------------------------
// Scheduled GC: prune stale cursors + cap change_event history per project.
// ---------------------------------------------------------------------------

const CURSOR_TTL_MICROS = 60_000_000n; // 60s
const MAX_EVENTS_PER_PROJECT = 2000;

export const onGcTick = spacetimedb.reducer({ timer: gcTick.rowType }, (ctx) => {
  const now = ctx.timestamp.microsSinceUnixEpoch;
  for (const c of [...ctx.db.cursor.iter()]) {
    if (c.online && now - c.updatedAt.microsSinceUnixEpoch > CURSOR_TTL_MICROS) {
      ctx.db.cursor.sessionId.update({ ...c, online: false });
    }
  }
  for (const p of [...ctx.db.project.iter()]) {
    const events = [...ctx.db.changeEvent.projectId.filter(p.id)].sort((a: any, b: any) =>
      a.seq < b.seq ? -1 : 1
    );
    const excess = events.length - MAX_EVENTS_PER_PROJECT;
    for (let i = 0; i < excess; i++) ctx.db.changeEvent.id.delete(events[i].id);
  }
});
