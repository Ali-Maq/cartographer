// Cartographer — HLD (High-Level Domains) clusterer
// ----------------------------------------------------------------------------
// A SpacetimeDB *client* that keeps a human-readable "domain" label on every
// graph node, so the live map can draw colored regions ("Auth", "Rendering",
// "Data layer") instead of a flat mess of symbols.
//
// FLOW (debounced; runs at most once per RUN_INTERVAL_MS, and only after a
// burst of structural change events has settled):
//   1. read ALL graph_node + graph_edge rows for the project from the cache
//   2. build a graphology graph and run communities-louvain to partition it
//   3. ask the LLM (JSON schema) to NAME each community from its member labels
//   4. setNodeDomain({ projectId, nodeKey, domain }) for every node whose
//      assigned domain changed (we skip no-op writes to keep the wire quiet)
//
// We coalesce bursts two ways: an EVENT_THRESHOLD of structural events triggers
// an early run, and a debounce timer collapses a flurry of edits into a single
// recluster. A min-interval guard prevents thrashing the LLM during heavy edits.
//
// Run:  tsx hld.ts   (env: SPACETIMEDB_URI, MODULE_NAME, PROJECT_ID,
//                     GEMINI_API_KEY; optional HLD_EVERY_N, HLD_INTERVAL_MS,
//                     HLD_PROVIDER, HLD_MODEL, HLD_RESOLUTION)

import 'dotenv/config';
import fs from 'node:fs';
import Graph from 'graphology';
import louvain from 'graphology-communities-louvain';
import { DbConnection, tables } from '../client/src/module_bindings';
import { generate, type Provider } from '../../ai-runner/llm';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const URI = process.env.SPACETIMEDB_URI ?? 'ws://127.0.0.1:3456';
const MODULE = process.env.MODULE_NAME ?? 'cartographer';
const PROJECT_ID = process.env.PROJECT_ID ? BigInt(process.env.PROJECT_ID) : undefined;

// Recluster after this many structural events (early trigger), and never more
// often than the min interval. The debounce window collapses bursts.
const EVERY_N = Number(process.env.HLD_EVERY_N ?? 6);
const DEBOUNCE_MS = Number(process.env.HLD_DEBOUNCE_MS ?? 2500);
const MIN_INTERVAL_MS = Number(process.env.HLD_INTERVAL_MS ?? 15000);
const LOUVAIN_RESOLUTION = Number(process.env.HLD_RESOLUTION ?? 1.0);

const HLD_PROVIDER = (process.env.HLD_PROVIDER as Provider) ?? 'gemini';
const HLD_MODEL = process.env.HLD_MODEL ?? 'gemini-2.5-flash';

const TOKEN_FILE = new URL('./.hld_token', import.meta.url);

// JSON schema for the cluster-naming call: id -> short domain name.
const NAMING_SCHEMA = {
  type: 'object',
  properties: {
    clusters: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' }, // community id we passed in
          name: { type: 'string' }, // 1-3 word domain label
        },
        required: ['id', 'name'],
      },
    },
  },
  required: ['clusters'],
} as const;

type NodeLite = { nodeKey: string; label: string; kind: string; lang?: string; domain?: string };

// ---------------------------------------------------------------------------
// Clusterer
// ---------------------------------------------------------------------------
class Clusterer {
  private conn: any;
  private ready = false;

  private pendingEvents = 0;
  private debounceTimer: NodeJS.Timeout | undefined;
  private lastRun = 0;
  private running = false;
  private rerunRequested = false;

  // remember last domain we wrote per nodeKey to skip redundant reducer calls
  private written = new Map<string, string>();
  // stable community-id -> human name, reused across runs so labels don't churn
  private nameCache = new Map<string, string>();

  start() {
    const saved = fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, 'utf8') : undefined;
    this.conn = DbConnection.builder()
      .withUri(URI)
      .withDatabaseName(MODULE)
      .withToken(saved || undefined)
      .onConnect((ctx: any, identity: any, token: string) => {
        if (token) fs.writeFileSync(TOKEN_FILE, token);
        console.log(
          `[hld] connected as ${identity.toHexString().slice(0, 12)}… ` +
            `project=${PROJECT_ID ?? 'ALL'} everyN=${EVERY_N}`
        );
        this.subscribe(ctx);
      })
      .onConnectError((_c: any, err: any) => console.error('[hld] connect error', err))
      .onDisconnect(() => console.log('[hld] disconnected'))
      .build();
  }

  private subscribe(ctx: any) {
    const nodeQuery = PROJECT_ID
      ? tables.graphNode.where((r: any) => r.projectId.eq(PROJECT_ID!))
      : tables.graphNode;
    const edgeQuery = PROJECT_ID
      ? tables.graphEdge.where((r: any) => r.projectId.eq(PROJECT_ID!))
      : tables.graphEdge;
    const ceQuery = PROJECT_ID
      ? tables.changeEvent.where((r: any) => r.projectId.eq(PROJECT_ID!).and(r.structural.eq(true)))
      : tables.changeEvent.where((r: any) => r.structural.eq(true));

    ctx
      .subscriptionBuilder()
      .onApplied(() => {
        this.ready = true;
        console.log('[hld] subscription applied; scheduling initial clustering');
        // Seed the written-cache from existing domains so we don't rewrite them.
        for (const n of [...this.conn.db.graphNode.iter()]) {
          if (n.domain) this.written.set(this.nk(n), n.domain);
        }
        this.schedule(true);
      })
      .subscribe([nodeQuery, edgeQuery, ceQuery]);

    // Any structural change nudges a recluster (debounced + thresholded).
    this.conn.db.changeEvent.onInsert((_c: any, ev: any) => {
      if (ev.structural) this.bump();
    });
    // Node add/remove obviously changes the partition too.
    this.conn.db.graphNode.onInsert(() => this.bump());
    this.conn.db.graphNode.onUpdate((_c: any, _o: any, _n: any) => this.bump());
    this.conn.db.graphEdge.onInsert(() => this.bump());
    this.conn.db.graphEdge.onUpdate(() => this.bump());
  }

  // ---- coalescing -------------------------------------------------------
  private bump() {
    if (!this.ready) return;
    this.pendingEvents++;
    // Early trigger once we've accumulated enough churn.
    if (this.pendingEvents >= EVERY_N) {
      this.schedule(true);
    } else {
      this.schedule(false);
    }
  }

  // schedule a run; `eager` shortens the debounce. Respects MIN_INTERVAL.
  private schedule(eager: boolean) {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    const sinceLast = Date.now() - this.lastRun;
    const wait = Math.max(eager ? 0 : DEBOUNCE_MS, MIN_INTERVAL_MS - sinceLast, 0);
    this.debounceTimer = setTimeout(() => void this.run(), wait);
  }

  // ---- the actual clustering pass ---------------------------------------
  private async run() {
    if (this.running) {
      // a run is in progress; remember to go again with the latest graph.
      this.rerunRequested = true;
      return;
    }
    this.running = true;
    this.pendingEvents = 0;
    this.lastRun = Date.now();
    try {
      const { nodes, edges } = this.readGraph();
      if (nodes.length < 2) {
        return; // nothing meaningful to cluster yet
      }

      // 1) build graphology graph (undirected for community detection).
      const g = new Graph({ type: 'undirected', multi: false, allowSelfLoops: false });
      const present = new Set<string>();
      for (const n of nodes) {
        if (!g.hasNode(n.nodeKey)) {
          g.addNode(n.nodeKey);
          present.add(n.nodeKey);
        }
      }
      for (const e of edges) {
        if (!present.has(e.srcKey) || !present.has(e.dstKey)) continue;
        if (e.srcKey === e.dstKey) continue;
        if (g.hasEdge(e.srcKey, e.dstKey)) {
          g.updateUndirectedEdgeAttribute(e.srcKey, e.dstKey, 'weight', (w: number) => (w ?? 1) + Math.max(1, e.weight));
        } else {
          g.addUndirectedEdge(e.srcKey, e.dstKey, { weight: Math.max(1, e.weight) });
        }
      }

      // 2) Louvain partition. communities -> { nodeKey: communityIndex }.
      const communities: Record<string, number> = louvain(g, {
        resolution: LOUVAIN_RESOLUTION,
        getEdgeWeight: 'weight',
      });

      // group node labels by community
      const byCommunity = new Map<number, NodeLite[]>();
      const nodeIndex = new Map<string, NodeLite>();
      for (const n of nodes) nodeIndex.set(n.nodeKey, n);
      for (const [nodeKey, c] of Object.entries(communities)) {
        const node = nodeIndex.get(nodeKey);
        if (!node) continue;
        const arr = byCommunity.get(c) ?? [];
        arr.push(node);
        byCommunity.set(c, arr);
      }
      if (byCommunity.size === 0) return;

      // 3) name the communities. We use a STABLE id (a signature of the
      //    member set) so an unchanged cluster keeps its cached name and we
      //    don't re-prompt the LLM or flip labels every run.
      const commToSig = new Map<number, string>();
      const toName: { id: string; members: NodeLite[] }[] = [];
      for (const [c, members] of byCommunity) {
        const sig = signature(members);
        commToSig.set(c, sig);
        if (!this.nameCache.has(sig)) toName.push({ id: sig, members });
      }
      if (toName.length) {
        const named = await this.nameClusters(toName);
        for (const { id, name } of named) this.nameCache.set(id, name);
      }

      // 4) write domains for nodes whose label changed.
      let writes = 0;
      for (const [c, members] of byCommunity) {
        const sig = commToSig.get(c)!;
        const domain = this.nameCache.get(sig) ?? fallbackName(members, c);
        for (const m of members) {
          if (this.written.get(m.nodeKey) === domain) continue;
          try {
            this.conn.reducers.setNodeDomain({
              projectId: this.projectIdOf(m),
              nodeKey: m.nodeKey,
              domain,
            });
            this.written.set(m.nodeKey, domain);
            writes++;
          } catch (e) {
            console.error(`[hld] setNodeDomain failed for ${m.nodeKey}:`, (e as any)?.message ?? e);
          }
        }
      }
      console.log(
        `[hld] reclustered ${nodes.length} nodes into ${byCommunity.size} domains ` +
          `(${writes} domain updates)`
      );
    } catch (e) {
      console.error('[hld] run failed:', (e as any)?.message ?? e);
    } finally {
      this.running = false;
      if (this.rerunRequested) {
        this.rerunRequested = false;
        this.schedule(false);
      }
    }
  }

  // Ask the LLM to name each cluster from its member symbols.
  private async nameClusters(
    clusters: { id: string; members: NodeLite[] }[]
  ): Promise<{ id: string; name: string }[]> {
    // Cap member lists so the prompt stays small even for huge clusters.
    const payload = clusters.map((c) => ({
      id: c.id,
      members: c.members
        .slice(0, 24)
        .map((m) => `${m.kind}:${m.label}${m.lang ? ` [${m.lang}]` : ''}`),
    }));
    const system =
      'You name software architecture domains. Given clusters of code symbols ' +
      '(files, classes, functions, imports), give each cluster a SHORT 1-3 word ' +
      'domain name in Title Case that a developer would recognize (e.g. "Auth", ' +
      '"Rendering", "Data Layer", "Networking", "UI Components"). Return JSON ' +
      'matching the schema: {clusters:[{id,name}]}, one entry per input cluster, ' +
      'reusing the exact ids given. No prose.';
    const user =
      'Name these clusters. Each id maps to a list of member symbols:\n' +
      JSON.stringify(payload);

    try {
      const res = await generate({
        provider: HLD_PROVIDER,
        model: HLD_MODEL,
        system,
        messages: [{ role: 'user', content: user }],
        temperature: 0.2,
        maxOutputTokens: 512,
        jsonSchema: NAMING_SCHEMA,
      });
      const out = res.json ?? safeParse(res.text);
      const list: any[] = out?.clusters ?? [];
      const valid = list
        .filter((x) => x && typeof x.id === 'string' && typeof x.name === 'string')
        .map((x) => ({ id: x.id, name: cleanName(x.name) }))
        .filter((x) => x.name);
      // Backfill any clusters the model skipped with deterministic names.
      const named = new Map(valid.map((v) => [v.id, v.name]));
      return clusters.map((c) => ({
        id: c.id,
        name: named.get(c.id) ?? fallbackName(c.members, 0),
      }));
    } catch (e) {
      console.error('[hld] naming LLM failed, using fallbacks:', (e as any)?.message ?? e);
      return clusters.map((c) => ({ id: c.id, name: fallbackName(c.members, 0) }));
    }
  }

  // ---- cache reads ------------------------------------------------------
  private readGraph(): { nodes: NodeLite[]; edges: { srcKey: string; dstKey: string; weight: number }[] } {
    const allNodes = [...this.conn.db.graphNode.iter()].filter(
      (n: any) => (!PROJECT_ID || n.projectId === PROJECT_ID) && !n.deleted
    );
    const allEdges = [...this.conn.db.graphEdge.iter()].filter(
      (e: any) => (!PROJECT_ID || e.projectId === PROJECT_ID) && !e.deleted
    );
    const nodes: NodeLite[] = allNodes.map((n: any) => ({
      nodeKey: n.nodeKey,
      label: n.label,
      kind: n.kind,
      lang: n.lang ?? undefined,
      domain: n.domain ?? undefined,
    }));
    const edges = allEdges.map((e: any) => ({
      srcKey: e.srcKey,
      dstKey: e.dstKey,
      weight: typeof e.weight === 'number' ? e.weight : 1,
    }));
    return { nodes, edges };
  }

  private projectIdOf(_m: NodeLite): bigint {
    // All nodes belong to PROJECT_ID when set; otherwise find the row to read it.
    if (PROJECT_ID) return PROJECT_ID;
    const row = [...this.conn.db.graphNode.iter()].find((n: any) => n.nodeKey === _m.nodeKey);
    return row?.projectId ?? 0n;
  }

  private nk(n: any): string {
    return n.nodeKey;
  }
}

// ---------------------------------------------------------------------------
// utils
// ---------------------------------------------------------------------------

// A stable signature for a cluster: sorted member keys hashed to a short id.
// Same members -> same id -> cached name reused (no churn, no extra LLM calls).
function signature(members: NodeLite[]): string {
  const keys = members.map((m) => m.nodeKey).sort();
  let h = 2166136261 >>> 0; // FNV-1a
  const s = keys.join('|');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return 'c' + (h >>> 0).toString(36) + '-' + members.length;
}

// Deterministic name when the LLM is unavailable: most common kind + a hint.
function fallbackName(members: NodeLite[], idx: number): string {
  if (!members.length) return `Domain ${idx}`;
  // Prefer a representative file/module label.
  const file = members.find((m) => m.kind === 'file' || m.kind === 'module');
  if (file) {
    const base = file.label.replace(/\.[a-z]+$/i, '').replace(/[_\-/]/g, ' ').trim();
    if (base) return titleCase(base).split(' ').slice(0, 3).join(' ');
  }
  const biggest = members
    .map((m) => m.label)
    .sort((a, b) => a.length - b.length)[0];
  return titleCase(biggest).split(' ').slice(0, 2).join(' ') || `Domain ${idx}`;
}

function cleanName(s: string): string {
  return s
    .replace(/["'`*_#]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .slice(0, 3)
    .join(' ');
}

function titleCase(s: string): string {
  return s
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function safeParse(text: string): any {
  try {
    return JSON.parse(text);
  } catch {}
  const m = text.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      return JSON.parse(m[0]);
    } catch {}
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------
new Clusterer().start();

process.on('SIGINT', () => {
  console.log('\n[hld] shutting down');
  process.exit(0);
});


