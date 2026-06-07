#!/usr/bin/env -S npx tsx
// hooks/capture-cartographer-event.ts
// ----------------------------------------------------------------------------
// Claude Code **PostToolUse** hook. Wire it up in .claude/settings.json:
//
//   { "hooks": { "PostToolUse": [ {
//       "matcher": "Edit|Write|MultiEdit|NotebookEdit",
//       "hooks": [ { "type": "command",
//         "command": "npx tsx /ABS/PATH/runner/hooks/capture-cartographer-event.ts" } ]
//   } ] } }
//
// Contract: Claude Code pipes a JSON event on stdin describing the tool call.
// We pull out the file that was touched, run `git diff -- <file>` for a diffstat
// + summary, connect to SpacetimeDB as a short-lived client, fire the
// recordChangeEvent reducer, and EXIT 0 (a hook must never block the agent —
// any failure is swallowed and logged to stderr).
//
// The ingestor (ingestor.ts) is subscribed to change_event and does the heavy
// lifting (re-parse + graph diff); this hook just emits the raw signal.
// ----------------------------------------------------------------------------

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DbConnection, tables } from '../../client/src/module_bindings';

const URI = process.env.SPACETIMEDB_URI ?? 'ws://127.0.0.1:3456';
const MODULE = process.env.MODULE_NAME ?? 'cartographer';
const PROJECT_ROOT = path.resolve(process.env.PROJECT_ROOT ?? process.cwd());
const PROJECT_NAME = process.env.PROJECT_NAME ?? path.basename(PROJECT_ROOT);
const ACTOR_NAME = process.env.HOOK_ACTOR_NAME ?? 'claude-code';
const ACTOR_COLOR = process.env.HOOK_ACTOR_COLOR ?? '#22c55e';
// Persisted token so this ephemeral client keeps a stable identity across calls.
const TOKEN_FILE = new URL('./.cartographer_hook_token', import.meta.url);

function log(...a: any[]) {
  // Hooks: stdout is reserved for the harness; chatter goes to stderr.
  console.error('[capture-hook]', ...a);
}

// --- read + parse the hook payload from stdin -------------------------------
function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let buf = '';
    if (process.stdin.isTTY) return resolve('');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (buf += c));
    process.stdin.on('end', () => resolve(buf));
    process.stdin.on('error', () => resolve(buf));
  });
}

interface Captured {
  tool: string;
  filePath: string; // absolute
  relPath: string; // relative to PROJECT_ROOT (this is the nodeKey)
}

// Claude Code PostToolUse payloads vary slightly by tool; dig the file out of
// the common shapes (tool_input.file_path / notebook_path / path).
function extractCapture(raw: string): Captured | undefined {
  let evt: any;
  try {
    evt = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const tool: string = evt.tool_name ?? evt.tool ?? 'unknown';
  const input = evt.tool_input ?? evt.toolInput ?? evt.input ?? {};
  const candidate =
    input.file_path ??
    input.filePath ??
    input.notebook_path ??
    input.path ??
    evt.file_path ??
    evt.filePath;
  if (!candidate || typeof candidate !== 'string') return undefined;

  const abs = path.isAbsolute(candidate) ? candidate : path.resolve(PROJECT_ROOT, candidate);
  const rel = path.relative(PROJECT_ROOT, abs).split(path.sep).join('/');
  // Ignore edits outside the mapped project.
  if (rel.startsWith('..')) {
    log(`skip: ${abs} is outside PROJECT_ROOT ${PROJECT_ROOT}`);
    return undefined;
  }
  return { tool, filePath: abs, relPath: rel };
}

// --- git diff for a summary + diffstat --------------------------------------
function gitDiff(absFile: string): { diffStat: string; summary: string } {
  try {
    // --no-color, working tree vs HEAD for this one path.
    const out = execFileSync(
      'git',
      ['diff', '--no-color', '--', absFile],
      { cwd: PROJECT_ROOT, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }
    );
    let added = 0;
    let removed = 0;
    for (const line of out.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) added++;
      else if (line.startsWith('-') && !line.startsWith('---')) removed++;
    }
    const diffStat = `+${added}/-${removed}`;
    const summary = out.trim()
      ? `Edited ${path.basename(absFile)} (${diffStat})`
      : `Touched ${path.basename(absFile)} (no tracked diff)`;
    return { diffStat, summary };
  } catch (e: any) {
    // Not a git repo / untracked / new file — still emit a useful signal.
    let lines = 0;
    try {
      lines = fs.readFileSync(absFile, 'utf8').split('\n').length;
    } catch {}
    return { diffStat: `+${lines}/-0`, summary: `Wrote ${path.basename(absFile)} (${lines} lines)` };
  }
}

async function main() {
  const raw = await readStdin();
  const cap = extractCapture(raw);
  if (!cap) {
    log('no file in payload — nothing to record');
    process.exit(0);
  }

  const { diffStat, summary } = gitDiff(cap.filePath);
  const saved =
    fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, 'utf8') : undefined;

  // Connect, find/create the project, record the event, then exit.
  await new Promise<void>((resolve) => {
    // Hard timeout so the hook can never hang the agent.
    const killer = setTimeout(() => {
      log('timeout — exiting');
      resolve();
    }, 8000);

    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(killer);
      resolve();
    };

    const conn = DbConnection.builder()
      .withUri(URI)
      .withDatabaseName(MODULE)
      .withToken(saved || undefined)
      .onConnect((ctx: any, _identity: any, token: string) => {
        if (token) {
          try {
            fs.writeFileSync(TOKEN_FILE, token);
          } catch {}
        }
        ctx
          .subscriptionBuilder()
          .onApplied(() => {
            try {
              const project = findOrCreateProject(ctx);
              if (project === undefined) {
                // Project row not present yet — create it and re-run on its
                // insert. createProject is fire-and-forget here.
                log('project row not found; created it — emitting on next insert');
                ctx.db.project.onInsert((_c: any, p: any) => {
                  if (p.rootPath === PROJECT_ROOT) {
                    emit(ctx, p.id, cap, summary, diffStat);
                    setTimeout(finish, 250);
                  }
                });
                ctx.reducers.createProject({ rootPath: PROJECT_ROOT, name: PROJECT_NAME });
                return;
              }
              emit(ctx, project.id, cap, summary, diffStat);
              // Give the reducer call a beat to flush, then disconnect.
              setTimeout(finish, 250);
            } catch (e) {
              log('emit failed', e);
              finish();
            }
          })
          .subscribe([
            // Only need the project table to resolve projectId.
            tables.project,
          ]);
      })
      .onConnectError((_ctx: any, err: any) => {
        log('connect error', err);
        finish();
      })
      .onDisconnect(() => finish())
      .build();

    // Best-effort disconnect once we're done.
    const cleanup = setInterval(() => {
      if (done) {
        clearInterval(cleanup);
        try {
          conn.disconnect?.();
        } catch {}
      }
    }, 100);
  });

  process.exit(0);
}

function findOrCreateProject(ctx: any): any | undefined {
  for (const p of ctx.db.project.iter()) {
    if (p.rootPath === PROJECT_ROOT) return p;
  }
  return undefined;
}

function emit(
  ctx: any,
  projectId: bigint,
  cap: Captured,
  summary: string,
  diffStat: string
) {
  ctx.reducers.recordChangeEvent({
    projectId,
    sessionId: 0n, // hook has no session of its own; ingestor/clients own sessions
    kind: 'edit',
    nodeKey: cap.relPath, // file path relative to root == the file's nodeKey
    edgeKey: undefined,
    summary,
    diffStat,
    structural: false, // the ingestor decides structural truth after re-parsing
    actorName: ACTOR_NAME,
    actorColor: ACTOR_COLOR,
  });
  log(`recorded change event for ${cap.relPath} (${cap.tool}) ${diffStat}`);
}

main().catch((e) => {
  log('fatal', e);
  process.exit(0); // never block the agent
});
