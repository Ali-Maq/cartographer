// ingestor.ts
// ----------------------------------------------------------------------------
// Cartographer INGESTOR — a long-lived SpacetimeDB *client* (same harness shape
// as panel/ai-runner/agent-runner.ts). It is the brain that turns raw file
// edits into a live structural graph:
//
//   change_event.onInsert  ->  read the edited file at change_event.nodeKey
//                          ->  tree-sitter parse it (extractor.ts)
//                          ->  diff its symbol/import footprint (graph.ts)
//                          ->  upsertNode / upsertEdge / deleteNode / deleteEdge
//                          ->  recordChangeEvent (structural=true) for the delta
//                          ->  setNodeDomain from Louvain communities
//
// nodeKey convention: a file's nodeKey is its path RELATIVE to project.rootPath
// (posix). The capture hook already writes change_event.nodeKey that way; we also
// fall back to parsing a path out of `summary` if nodeKey is missing.
//
// changeSeq: the server assigns the authoritative `seq` inside recordChangeEvent
// and we can't read it back synchronously, so for upsertNode/Edge we pass a
// LOCAL monotonically-increasing bigint — provenance only. The client pulses on
// graph_node.updatedAt changing, not on this number.
//
// Run:  npm run ingestor      (scripts.ingestor = tsx ingestor.ts)
// ----------------------------------------------------------------------------

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { DbConnection, tables } from '../client/src/module_bindings';
import { parseSource, isParseable, type ParsedFile } from './extractor';
import { ProjectGraph, type FileDelta } from './graph';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const URI = process.env.SPACETIMEDB_URI ?? 'ws://127.0.0.1:3456';
const MODULE = process.env.MODULE_NAME ?? 'cartographer';
const PROJECT_ROOT = path.resolve(process.env.PROJECT_ROOT ?? process.cwd());
const PROJECT_NAME = process.env.PROJECT_NAME ?? path.basename(PROJECT_ROOT);
const ACTOR_NAME = process.env.INGESTOR_ACTOR_NAME ?? 'ingestor';
const ACTOR_COLOR = process.env.INGESTOR_ACTOR_COLOR ?? '#7c3aed';
// Persisted token so the ingestor keeps a stable identity across restarts.
const TOKEN_FILE = new URL('./.cartographer_ingestor_token', import.meta.url);

function log(...a: any[]) {
  console.log('[ingestor]', ...a);
}

// ---------------------------------------------------------------------------
// The ingestor
// ---------------------------------------------------------------------------
class Ingestor {
  private conn: any;
  private projectId: bigint | undefined;
  private myIdentity: any;
  // Presence: the ingestor registers one session representing the agent it
  // watches, and moves that session's cursor to each edited node so viewers see
  // a live "the agent is working here" flag hop around the map.
  private sessionId: bigint | undefined;
  private graph = new ProjectGraph();
  // Local provenance counter for upsert/delete changeSeq (NOT the server seq).
  private changeSeq = 0n;
  // De-dupe: change_event ids we've already processed.
  private processed = new Set<string>();
  // Serialize processing so graph diffs don't interleave.
  private chain: Promise<void> = Promise.resolve();
  // Domains we've already pushed (nodeKey -> 'cluster-N'), so we diff against our
  // own record rather than the SDK row cache (which lags our writes by a tick).
  private pushedDomains = new Map<string, string>();
  // Debounce handle for domain refresh — coalesces bursts and lets the row cache
  // settle before we update domains (avoids "update row not in cache" warnings).
  private domainTimer: ReturnType<typeof setTimeout> | null = null;

  connect() {
    const saved = fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, 'utf8') : undefined;
    this.conn = DbConnection.builder()
      .withUri(URI)
      .withDatabaseName(MODULE)
      .withToken(saved || undefined)
      .onConnect((ctx: any, identity: any, token: string) => {
        if (token) {
          try {
            fs.writeFileSync(TOKEN_FILE, token);
          } catch {}
        }
        this.myIdentity = identity;
        log(`connected as ${identity.toHexString().slice(0, 12)}… root=${PROJECT_ROOT}`);
        this.subscribe(ctx);
      })
      .onConnectError((_ctx: any, err: any) => log('connect error', err))
      .onDisconnect(() => log('disconnected'))
      .build();
  }

  private subscribe(ctx: any) {
    ctx
      .subscriptionBuilder()
      .onApplied(() => {
        log('subscription applied');
        this.resolveProject(ctx);
        // Drain change events that arrived before we connected.
        for (const ev of [...this.conn.db.changeEvent.iter()]) this.onChange(ev);
      })
      .subscribe([
        tables.project,
        tables.changeEvent,
        tables.graphNode,
        tables.graphEdge,
        tables.session,
      ]);

    this.conn.db.changeEvent.onInsert((_c: any, ev: any) => this.onChange(ev));
    // If the project row appears after we connect, adopt it.
    this.conn.db.project.onInsert((_c: any, p: any) => {
      if (p.rootPath === PROJECT_ROOT && this.projectId === undefined) {
        this.projectId = p.id;
        log(`adopted project id=${p.id}`);
        this.bootstrapAndPush();
        this.ensureSession();
      }
    });
    // Capture our own session id once startSession lands, so we can drive its
    // presence cursor.
    const adoptSession = (s: any) => {
      if (
        this.sessionId === undefined &&
        this.projectId !== undefined &&
        s.projectId === this.projectId &&
        this.sameIdentity(s.identity)
      ) {
        this.sessionId = s.id;
        log(`presence session id=${s.id} (${s.label})`);
      }
    };
    this.conn.db.session.onInsert((_c: any, s: any) => adoptSession(s));
    this.conn.db.session.onUpdate((_c: any, _o: any, s: any) => adoptSession(s));
  }

  // Register (once) a presence session representing the watched agent. The
  // cursor for this session then follows each edit. Idempotent server-side
  // (startSession dedupes by identity+project).
  private ensureSession() {
    if (this.projectId === undefined) return;
    // If a session for us already exists in cache, adopt it; else create one.
    for (const s of this.conn.db.session.iter()) {
      if (s.projectId === this.projectId && this.sameIdentity(s.identity)) {
        this.sessionId = s.id;
        break;
      }
    }
    this.conn.reducers.startSession({
      projectId: this.projectId,
      kind: 'claude',
      label: 'Claude Code',
      model: undefined,
      color: '#22c55e',
    });
  }

  // Compare a row's identity to ours (hex string is the most portable form).
  private sameIdentity(other: any): boolean {
    const a = this.myIdentity?.toHexString?.();
    const b = other?.toHexString?.();
    return !!a && !!b && a === b;
  }

  // Move our presence cursor to the node touched by an editor event.
  private moveEditorCursor(ev: any) {
    if (this.sessionId === undefined || this.projectId === undefined) return;
    if (!ev.nodeKey) return;
    try {
      this.conn.reducers.moveCursor({
        sessionId: this.sessionId,
        projectId: this.projectId,
        label: ev.actorName || 'Claude Code',
        color: ev.actorColor || '#22c55e',
        activeNodeKey: ev.nodeKey,
      });
    } catch (e) {
      log('moveCursor failed', e);
    }
  }

  private resolveProject(ctx: any) {
    for (const p of ctx.db.project.iter()) {
      if (p.rootPath === PROJECT_ROOT) {
        this.projectId = p.id;
        log(`found project id=${p.id} (${p.name})`);
        this.bootstrapAndPush();
        this.ensureSession();
        return;
      }
    }
    // No project yet — create it; we'll adopt it on the insert callback.
    log(`no project for ${PROJECT_ROOT}; creating "${PROJECT_NAME}"`);
    ctx.reducers.createProject({ rootPath: PROJECT_ROOT, name: PROJECT_NAME });
  }

  private bootstrapped = false;

  // Index every source file on disk AND push the whole graph to the DB, so the
  // live map shows the current architecture immediately on startup; subsequent
  // edits then animate as deltas against this seeded state.
  private bootstrapAndPush() {
    if (this.bootstrapped || this.projectId === undefined) return;
    this.bootstrapped = true;
    try {
      const files = walkSource(PROJECT_ROOT);
      let pushed = 0;
      for (const abs of files) {
        const rel = relKey(abs);
        const src = safeRead(abs);
        if (src === undefined) continue;
        const parsed = parseSource(abs, src);
        const delta = this.graph.applyFileUpdate(rel, parsed, { lang: langOf(abs), loc: lineCount(src) });
        if (delta.addedNodes.length + delta.addedEdges.length > 0) {
          this.pushDeltaQuiet(delta);
          pushed++;
        }
      }
      // Reconcile: drop any DB rows that no longer exist on disk (files/symbols
      // removed while the ingestor was down), so a restart converges to truth.
      const reconciled = this.reconcileDeletions();
      this.scheduleDomainRefresh();
      log(
        `bootstrapped + pushed ${pushed} file(s) to the live map ` +
          `(${this.graph.nodeCount} nodes / ${this.graph.edgeCount} edges` +
          (reconciled ? `, reconciled ${reconciled} stale row(s)` : '') + `)`
      );
    } catch (e) {
      log('bootstrap error', e);
    }
  }

  // Push a delta's nodes/edges WITHOUT recording a per-file change_event (avoids
  // narration spam during the initial bulk load).
  private pushDeltaQuiet(delta: FileDelta) {
    const pid = this.projectId!;
    const r = this.conn.reducers;
    for (const n of delta.addedNodes) {
      r.upsertNode({
        projectId: pid,
        nodeKey: n.nodeKey,
        kind: n.kind,
        label: n.label,
        parentKey: n.parentKey ?? undefined,
        lang: n.lang ?? undefined,
        loc: n.loc | 0,
        changeSeq: this.nextSeq(),
      });
    }
    for (const e of delta.addedEdges) {
      r.upsertEdge({
        projectId: pid,
        edgeKey: e.edgeKey,
        srcKey: e.srcKey,
        dstKey: e.dstKey,
        kind: e.kind,
        weight: e.weight | 0,
        changeSeq: this.nextSeq(),
      });
    }
  }

  // After a bootstrap, mark any live DB row whose key is no longer present in the
  // freshly-built in-memory graph as deleted. Returns how many rows it dropped.
  private reconcileDeletions(): number {
    const pid = this.projectId!;
    const r = this.conn.reducers;
    let dropped = 0;
    for (const node of this.conn.db.graphNode.iter()) {
      if (node.projectId !== pid || node.deleted) continue;
      if (!this.graph.hasNode(node.nodeKey)) {
        r.deleteNode({ projectId: pid, nodeKey: node.nodeKey, changeSeq: this.nextSeq() });
        dropped++;
      }
    }
    for (const edge of this.conn.db.graphEdge.iter()) {
      if (edge.projectId !== pid || edge.deleted) continue;
      if (!this.graph.hasEdge(edge.edgeKey)) {
        r.deleteEdge({ projectId: pid, edgeKey: edge.edgeKey, changeSeq: this.nextSeq() });
        dropped++;
      }
    }
    return dropped;
  }

  // --- change handling -----------------------------------------------------
  private onChange(ev: any) {
    if (this.projectId !== undefined && ev.projectId !== this.projectId) return;
    const id = ev.id.toString();
    if (this.processed.has(id)) return;
    this.processed.add(id);
    // Presence: hop the agent cursor to the touched node on any *editor* event
    // (not our own structural bookkeeping), so viewers see where work is happening.
    if (ev.actorName !== ACTOR_NAME && ev.nodeKey) this.moveEditorCursor(ev);
    // Don't loop on our own structural events.
    if (ev.actorName === ACTOR_NAME && ev.structural) return;
    // Serialize.
    this.chain = this.chain.then(() => this.process(ev)).catch((e) => log('process error', e));
  }

  private async process(ev: any) {
    const rel = this.relPathOf(ev);
    if (!rel) {
      return; // nothing actionable
    }
    if (this.projectId === undefined) {
      log('no projectId yet — deferring change');
      this.processed.delete(ev.id.toString()); // allow retry once project lands
      return;
    }
    if (!isParseable(rel)) {
      // Non-code file: still surface a (non-structural) presence, but no graph.
      return;
    }

    const abs = path.join(PROJECT_ROOT, rel);
    const src = safeRead(abs);

    let delta: FileDelta;
    if (src === undefined) {
      // File is gone -> remove it from the graph.
      delta = this.graph.removeFile(rel);
      log(`file removed: ${rel}`);
    } else {
      const parsed: ParsedFile = parseSource(abs, src);
      delta = this.graph.applyFileUpdate(rel, parsed, {
        lang: langOf(abs),
        loc: lineCount(src),
      });
    }

    // Genuine structural change = a new symbol/dep appeared, or one was removed.
    // addedNodes always re-emits every node (for loc/label freshness), so it
    // must NOT gate structural detection — use freshNodes instead. Comment /
    // whitespace / body-only edits produce zero here and record no "structure"
    // event (the hook's "edit" event already pulses the file in the client).
    const structurallyChanged =
      delta.freshNodes.length +
      delta.removedNodes.length +
      delta.addedEdges.length +
      delta.removedEdges.length;
    if (structurallyChanged === 0) {
      return; // nothing structural changed (e.g. comment/whitespace edit)
    }

    this.applyDelta(rel, delta, ev);
  }

  private applyDelta(rel: string, delta: FileDelta, srcEvent: any) {
    const pid = this.projectId!;
    const r = this.conn.reducers;

    // Order: remove edges -> remove nodes -> upsert nodes -> upsert edges.
    for (const edgeKey of delta.removedEdges) {
      r.deleteEdge({ projectId: pid, edgeKey, changeSeq: this.nextSeq() });
    }
    for (const nodeKey of delta.removedNodes) {
      r.deleteNode({ projectId: pid, nodeKey, changeSeq: this.nextSeq() });
    }
    for (const n of delta.addedNodes) {
      r.upsertNode({
        projectId: pid,
        nodeKey: n.nodeKey,
        kind: n.kind,
        label: n.label,
        parentKey: n.parentKey ?? undefined,
        lang: n.lang ?? undefined,
        loc: n.loc | 0, // i32
        changeSeq: this.nextSeq(),
      });
    }
    for (const e of delta.addedEdges) {
      r.upsertEdge({
        projectId: pid,
        edgeKey: e.edgeKey,
        srcKey: e.srcKey,
        dstKey: e.dstKey,
        kind: e.kind,
        weight: e.weight | 0, // i32
        changeSeq: this.nextSeq(),
      });
    }

    // Record ONE structural change event summarizing this file's delta. The
    // narrator subscribes to these. seq is assigned server-side.
    const summary = summarizeDelta(rel, delta);
    const fileNodeKey = rel.replace(/\.(tsx|ts|jsx|js|mjs|cjs)$/i, ''); // file node key (ext-less)
    r.recordChangeEvent({
      projectId: pid,
      sessionId: srcEvent.sessionId ?? 0n,
      kind: 'structure',
      nodeKey: rel, // the file path (matches the edit event)
      edgeKey: undefined,
      summary,
      diffStat: deltaStat(delta),
      structural: true,
      actorName: ACTOR_NAME,
      actorColor: ACTOR_COLOR,
    });

    // Recompute communities and push any domain changes (debounced).
    this.scheduleDomainRefresh();

    log(
      `${rel}: +${delta.addedNodes.length}n/-${delta.removedNodes.length}n ` +
        `+${delta.addedEdges.length}e/-${delta.removedEdges.length}e ` +
        `(graph: ${this.graph.nodeCount} nodes / ${this.graph.edgeCount} edges)`
    );
    void fileNodeKey; // (kept for clarity; file nodeKey is `rel` here)
  }

  // Coalesce domain refreshes: schedule one shortly after a structural change so
  // the row cache absorbs our just-pushed upserts before we update domains.
  private scheduleDomainRefresh() {
    if (this.domainTimer) return;
    this.domainTimer = setTimeout(() => {
      this.domainTimer = null;
      try {
        this.refreshDomains();
      } catch (e) {
        log('domain refresh error', e);
      }
    }, 600);
  }

  // Re-run Louvain and push domain assignments that differ from what we last
  // pushed, so clusters re-colour as the architecture evolves. Diffing against
  // our own pushedDomains map (not the SDK cache) avoids updating rows the cache
  // hasn't caught up on yet.
  private refreshDomains() {
    const pid = this.projectId!;
    const domains = this.graph.detectDomains();
    if (domains.size === 0) return;
    let pushed = 0;
    for (const [nodeKey, domain] of domains) {
      // Only assign domains to nodes the cache has confirmed exist, so we never
      // update a row the client cache doesn't know about.
      if (!this.graph.hasNode(nodeKey)) continue;
      if (this.pushedDomains.get(nodeKey) === domain) continue;
      this.conn.reducers.setNodeDomain({ projectId: pid, nodeKey, domain });
      this.pushedDomains.set(nodeKey, domain);
      pushed++;
    }
    // Forget domains for nodes that no longer exist (keeps the map bounded).
    for (const key of [...this.pushedDomains.keys()]) {
      if (!domains.has(key)) this.pushedDomains.delete(key);
    }
    if (pushed) log(`updated ${pushed} node domain(s)`);
  }

  // --- helpers -------------------------------------------------------------

  // The edited file's project-relative path. Prefer change_event.nodeKey; else
  // try to dig a path out of the summary text.
  private relPathOf(ev: any): string | undefined {
    const fromKey: string | undefined = ev.nodeKey ?? undefined;
    if (fromKey && !fromKey.startsWith('ext:') && !fromKey.includes('#')) {
      return normalizeRel(fromKey);
    }
    // Fallback: extract a path-looking token from the summary.
    const m = String(ev.summary ?? '').match(/([\w./-]+\.(?:tsx?|jsx?|mjs|cjs))/);
    if (m) return normalizeRel(m[1]);
    return undefined;
  }

  private nextSeq(): bigint {
    this.changeSeq += 1n;
    return this.changeSeq;
  }
}

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------
function summarizeDelta(rel: string, d: FileDelta): string {
  const parts: string[] = [];
  // Describe GENUINELY-new symbols only (freshNodes), not re-touched upserts.
  const addedSyms = d.freshNodes.filter((n) => n.kind !== 'file' && n.kind !== 'external');
  if (addedSyms.length) {
    const shown = addedSyms.map((n) => n.label).slice(0, 4).join(', ');
    const more = addedSyms.length > 4 ? ` +${addedSyms.length - 4} more` : '';
    parts.push(`added ${shown}${more}`);
  }
  if (d.removedNodes.length) {
    parts.push(`removed ${d.removedNodes.length} symbol/node(s)`);
  }
  const newImports = d.addedEdges.filter((e) => e.kind === 'imports' || e.kind === 'uses');
  if (newImports.length) {
    parts.push(`new dependency on ${newImports.map((e) => labelOfDst(e.dstKey)).slice(0, 3).join(', ')}`);
  }
  const removedImports = d.removedEdges.filter((k) => k.includes('=>imports=>') || k.includes('=>uses=>'));
  if (removedImports.length) {
    parts.push(`dropped ${removedImports.length} dependency edge(s)`);
  }
  const base = rel.split('/').pop() ?? rel;
  return parts.length ? `${base}: ${parts.join('; ')}` : `${base}: structure updated`;
}

function deltaStat(d: FileDelta): string {
  // Honest counts: genuinely-new nodes/edges vs genuinely-removed ones.
  const adds = d.freshNodes.length + d.addedEdges.length;
  const dels = d.removedNodes.length + d.removedEdges.length;
  return `+${adds}/-${dels}`;
}

function labelOfDst(dstKey: string): string {
  if (dstKey.startsWith('ext:')) return dstKey.slice(4);
  const base = dstKey.split('/').pop() ?? dstKey;
  return base;
}

// ---------------------------------------------------------------------------
// FS helpers
// ---------------------------------------------------------------------------
const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'coverage',
  'out',
  '.turbo',
  'module_bindings', // generated; not source we want to map as authored code
]);

function walkSource(root: string, acc: string[] = []): string[] {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    const full = path.join(root, e.name);
    if (e.isDirectory()) {
      if (IGNORE_DIRS.has(e.name) || e.name.startsWith('.')) continue;
      walkSource(full, acc);
    } else if (e.isFile() && isParseable(e.name)) {
      acc.push(full);
    }
  }
  return acc;
}

function safeRead(abs: string): string | undefined {
  try {
    if (!fs.existsSync(abs)) return undefined;
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return undefined;
  }
}

function relKey(abs: string): string {
  return path.relative(PROJECT_ROOT, abs).split(path.sep).join('/');
}
function normalizeRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}
function lineCount(src: string): number {
  if (!src) return 0;
  return src.split('\n').length;
}
function langOf(abs: string): string {
  const ext = path.extname(abs).toLowerCase().replace('.', '');
  return ext || 'ts';
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------
log(`starting — uri=${URI} module=${MODULE} root=${PROJECT_ROOT}`);
const ingestor = new Ingestor();
ingestor.connect();

process.on('SIGINT', () => {
  log('shutting down');
  process.exit(0);
});
