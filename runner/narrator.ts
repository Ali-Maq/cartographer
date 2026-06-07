// Cartographer — NARRATOR client
// ----------------------------------------------------------------------------
// A standalone SpacetimeDB *client* (same harness shape as ai-runner's
// agent-runner.ts) whose entire job is: watch structural change events appear,
// turn each into a spoken sentence, and write that back into the database so
// every connected viewer hears the architecture evolve.
//
// FLOW (per structural change_event row, on insert):
//   1. resolve graph context (the touched node / edge) from the local cache
//   2. narrate(ev, ctx) -> sentence            (Gemini, see narrate.ts)
//   3. setNarration({ changeEventId, narration })   -> persists the caption
//   4. tts(sentence) -> mp3 bytes              (Azure gpt-4o-mini-tts)
//   5. write ./audio/<id>.mp3, then
//      setAudioUrl({ changeEventId, audioUrl })  -> a served path or data URL
//
// We subscribe with change_event.where(structural) so only architecturally
// meaningful edits get a voice (pure formatting churn stays silent). Work is
// serialized through a small async queue so we never fire ten TTS calls at once
// during an edit burst; the queue also de-dupes by event id.
//
// Run:  tsx narrator.ts      (env: SPACETIMEDB_URI, MODULE_NAME, GEMINI_API_KEY,
//                             AZURE_API_KEY; optional AUDIO_DIR, AUDIO_BASE_URL,
//                             NARRATOR_AUDIO_MODE=file|data|none)

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DbConnection, tables } from '../client/src/module_bindings';
import { narrate, tts, type ChangeEventLike, type NarrateContext } from './narrate';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const URI = process.env.SPACETIMEDB_URI ?? 'ws://127.0.0.1:3456';
const MODULE = process.env.MODULE_NAME ?? 'cartographer';
const PROJECT_ID = process.env.PROJECT_ID ? BigInt(process.env.PROJECT_ID) : undefined;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIO_DIR = process.env.AUDIO_DIR
  ? path.resolve(process.env.AUDIO_DIR)
  : path.join(HERE, 'audio');
// How the audioUrl is exposed to clients:
//   'file' -> a path/URL string (AUDIO_BASE_URL + /<id>.mp3, or a relative ./audio path)
//   'data' -> a base64 data: URL embedded directly in the row (no static server needed)
//   'none' -> skip TTS entirely (narration text only)
const AUDIO_MODE = (process.env.NARRATOR_AUDIO_MODE ?? 'file') as 'file' | 'data' | 'none';
// If you serve ./audio over HTTP, set this (e.g. http://127.0.0.1:8788). When
// unset in 'file' mode we store a relative "audio/<id>.mp3" path; the client can
// resolve it however it likes.
const AUDIO_BASE_URL = process.env.AUDIO_BASE_URL?.replace(/\/+$/, '');

const TOKEN_FILE = new URL('./.narrator_token', import.meta.url);

// Gemini's free tier caps gemini-2.5-flash at ~5 requests/min, so we pace LLM
// calls. 13s keeps us safely under the limit; live single edits still narrate
// instantly (the delay only applies when more events are queued behind them).
const MIN_INTERVAL_MS = Number(process.env.NARRATOR_MIN_INTERVAL_MS ?? 13000);
// Whether to narrate the pre-existing backlog on startup. Off by default so a
// fresh narrator doesn't burst-hammer the rate limit; turn on to backfill.
const BACKFILL = /^(1|true|yes)$/i.test(process.env.NARRATOR_BACKFILL ?? '');

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Narrator
// ---------------------------------------------------------------------------
class Narrator {
  private conn: any;
  private ready = false;

  // serialized work queue (de-duped by event id) so bursts don't stampede TTS
  private queue: any[] = [];
  private queued = new Set<string>();
  private done = new Set<string>();
  private inFlight = false;

  start() {
    fs.mkdirSync(AUDIO_DIR, { recursive: true });
    const saved = fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, 'utf8') : undefined;
    this.conn = DbConnection.builder()
      .withUri(URI)
      .withDatabaseName(MODULE)
      .withToken(saved || undefined)
      .onConnect((ctx: any, identity: any, token: string) => {
        if (token) fs.writeFileSync(TOKEN_FILE, token);
        console.log(
          `[narrator] connected as ${identity.toHexString().slice(0, 12)}… ` +
            `project=${PROJECT_ID ?? 'ALL'} audioMode=${AUDIO_MODE}`
        );
        this.subscribe(ctx);
      })
      .onConnectError((_c: any, err: any) => console.error('[narrator] connect error', err))
      .onDisconnect(() => console.log('[narrator] disconnected'))
      .build();
  }

  private subscribe(ctx: any) {
    // We need the graph tables to resolve context, plus the structural change
    // events themselves. Filter to PROJECT_ID when given; otherwise watch all.
    const ceQuery = PROJECT_ID
      ? tables.changeEvent.where((r: any) => r.projectId.eq(PROJECT_ID!).and(r.structural.eq(true)))
      : tables.changeEvent.where((r: any) => r.structural.eq(true));
    const nodeQuery = PROJECT_ID
      ? tables.graphNode.where((r: any) => r.projectId.eq(PROJECT_ID!))
      : tables.graphNode;
    const edgeQuery = PROJECT_ID
      ? tables.graphEdge.where((r: any) => r.projectId.eq(PROJECT_ID!))
      : tables.graphEdge;

    ctx
      .subscriptionBuilder()
      .onApplied(() => {
        this.ready = true;
        console.log(
          `[narrator] subscription applied; watching structural change events ` +
            `(backfill=${BACKFILL}, minInterval=${MIN_INTERVAL_MS}ms)`
        );
        // Backfill (opt-in): narrate structural events that already lack a
        // narration. Off by default so we don't burst past the rate limit.
        if (BACKFILL) {
          for (const ev of [...this.conn.db.changeEvent.iter()]) {
            if (ev.structural && !ev.narration) this.enqueue(ev);
          }
        }
      })
      .subscribe([ceQuery, nodeQuery, edgeQuery]);

    // New structural events arrive here.
    this.conn.db.changeEvent.onInsert((_c: any, ev: any) => {
      if (ev.structural && !ev.narration) this.enqueue(ev);
    });
    // An event may be inserted before its node/edge lands, or re-emitted; pick
    // it up on update too if it still has no narration.
    this.conn.db.changeEvent.onUpdate((_c: any, _o: any, ev: any) => {
      if (ev.structural && !ev.narration && !this.done.has(idKey(ev))) this.enqueue(ev);
    });
  }

  // ---- queue ------------------------------------------------------------
  private enqueue(ev: any) {
    if (!this.ready) {
      // onApplied backfill will catch it; but if we're mid-connect just stash.
    }
    const key = idKey(ev);
    if (this.done.has(key) || this.queued.has(key)) return;
    this.queued.add(key);
    this.queue.push(ev);
    void this.pump();
  }

  private async pump() {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      while (this.queue.length) {
        const ev = this.queue.shift();
        const key = idKey(ev);
        this.queued.delete(key);
        if (this.done.has(key)) continue;
        await this.handle(ev).catch((e) =>
          console.error(`[narrator] event ${key} failed:`, (e as any)?.message ?? e)
        );
        this.done.add(key);
        // Pace the next LLM call so we stay under the provider's rate limit.
        // Only waits when there's more work queued — a lone live edit narrates
        // immediately.
        if (this.queue.length > 0 && MIN_INTERVAL_MS > 0) {
          await sleep(MIN_INTERVAL_MS);
        }
      }
    } finally {
      this.inFlight = false;
    }
  }

  // ---- one event --------------------------------------------------------
  private async handle(ev: any) {
    const key = idKey(ev);
    const ctx = this.contextFor(ev);
    const evLike: ChangeEventLike = {
      id: ev.id,
      kind: ev.kind,
      nodeKey: ev.nodeKey ?? undefined,
      edgeKey: ev.edgeKey ?? undefined,
      summary: ev.summary,
      diffStat: ev.diffStat ?? undefined,
      actorName: ev.actorName ?? undefined,
      structural: ev.structural,
    };

    const sentence = await narrate(evLike, ctx);
    console.log(`[narrator] #${key}: ${sentence}`);
    // 1) persist the caption immediately so the UI shows text before audio.
    try {
      this.conn.reducers.setNarration({ changeEventId: ev.id, narration: sentence });
    } catch (e) {
      console.error(`[narrator] setNarration failed for ${key}:`, (e as any)?.message ?? e);
    }

    if (AUDIO_MODE === 'none') return;

    // 2) synthesize + publish audio (best effort; never blocks the caption).
    try {
      const mp3 = await tts(sentence);
      const audioUrl = await this.publishAudio(ev.id, mp3);
      this.conn.reducers.setAudioUrl({ changeEventId: ev.id, audioUrl });
    } catch (e) {
      console.error(`[narrator] tts/audio failed for ${key} (caption stands):`, (e as any)?.message ?? e);
    }
  }

  // Write mp3 to disk and/or return the right URL string for the row.
  private async publishAudio(id: bigint, mp3: Buffer): Promise<string> {
    if (AUDIO_MODE === 'data') {
      return `data:audio/mpeg;base64,${mp3.toString('base64')}`;
    }
    const file = path.join(AUDIO_DIR, `${id.toString()}.mp3`);
    await fs.promises.writeFile(file, mp3);
    if (AUDIO_BASE_URL) return `${AUDIO_BASE_URL}/${id.toString()}.mp3`;
    // Relative path the client can prefix with however it serves ./audio.
    return `audio/${id.toString()}.mp3`;
  }

  // Resolve the graph facts around this event from the local subscription cache.
  private contextFor(ev: any): NarrateContext {
    const ctx: NarrateContext = {};
    if (ev.nodeKey) {
      const node = this.nodeByKey(ev.projectId, ev.nodeKey);
      if (node) {
        ctx.nodeLabel = node.label;
        ctx.nodeKind = node.kind;
        ctx.nodeLang = node.lang ?? undefined;
        ctx.domain = node.domain ?? undefined;
      }
    }
    if (ev.edgeKey) {
      const edge = this.edgeByKey(ev.projectId, ev.edgeKey);
      if (edge) {
        ctx.edgeKind = edge.kind;
        ctx.edgeSrcLabel = this.nodeByKey(ev.projectId, edge.srcKey)?.label ?? edge.srcKey;
        ctx.edgeDstLabel = this.nodeByKey(ev.projectId, edge.dstKey)?.label ?? edge.dstKey;
      }
    }
    return ctx;
  }

  private nodeByKey(projectId: bigint, nodeKey: string) {
    return [...this.conn.db.graphNode.iter()].find(
      (n: any) => n.projectId === projectId && n.nodeKey === nodeKey
    );
  }

  private edgeByKey(projectId: bigint, edgeKey: string) {
    return [...this.conn.db.graphEdge.iter()].find(
      (e: any) => e.projectId === projectId && e.edgeKey === edgeKey
    );
  }
}

function idKey(ev: any): string {
  return ev.id.toString();
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------
new Narrator().start();

process.on('SIGINT', () => {
  console.log('\n[narrator] shutting down');
  process.exit(0);
});
