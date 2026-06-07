# Cartographer — a live, narrated architecture map for AI coding sessions

> Watch software draw itself. As an AI agent (Claude Code, Codex, …) edits your
> codebase, Cartographer turns each change into a live, evolving architecture
> map — nodes appear, dependencies connect, clusters re-form, and a narrator
> describes what just changed and why it matters structurally.

*Built for the SpacetimeDB Launchpad Hackathon (NYC, a16z Tech Week).*

**Live demo:** https://cartographer-pi.vercel.app
**Code:** https://github.com/Ali-Maq/cartographer
**Backend:** SpacetimeDB module `amy-cartographer` on Maincloud
(dashboard: https://spacetimedb.com/amy-cartographer)

![Cartographer — live architecture constellation](docs/01-constellation.png)
![Multiplayer cursors + live presence](docs/02-multiplayer-cursors.png)

---

## The idea

When you let an AI agent build, you lose the mental model. Files fly by in a
transcript; you can't *see* the system taking shape. Cartographer reconstructs
that picture in real time and shows it as a map that grows as the agent works —
the way an air-traffic display shows planes, not flight logs.

It's built on SpacetimeDB because the architecture graph **is** live shared
state: every node, edge, and change event is a row, every viewer subscribes to
the same tables, and the map updates the instant a reducer runs. No polling, no
bespoke websocket layer — the database *is* the realtime backend.

## How it works

```
 Claude Code / Codex          runner (Node SpacetimeDB clients)         SpacetimeDB              browser
 ───────────────────          ────────────────────────────────         ───────────              ───────
  edits a file
       │ PostToolUse hook
       ▼
  capture-cartographer-event ──► recordChangeEvent ──────────────────►  change_event ──┐
                                                                                         │ subscribe
  ingestor:                                                                              ▼
    • re-parse file (tree-sitter)                                       graph_node    React Flow
    • diff vs prior footprint (graphology)  ──► upsertNode/Edge ─────►  graph_edge  ── constellation
    • Louvain community detection           ──► setNodeDomain ───────►  (domains)      + pulse + feed
                                                                                         ▲
  narrator:                                                                              │ subscribe
    • watch structural change_events                                                     │
    • Gemini → one-sentence narration       ──► setNarration ────────►  change_event ────┘
    • (optional) Azure TTS → mp3            ──► setAudioUrl
```

Three small Node processes act as SpacetimeDB **clients** (the same pattern the
docs recommend: reducers can't do network/LLM/filesystem work, so clients do it
and write results back as rows):

1. **The capture hook** (`runner/hooks/capture-cartographer-event.ts`) — a
   Claude Code `PostToolUse` hook. On every Edit/Write it reads the tool payload
   from stdin, runs `git diff` for a diffstat, and fires the `recordChangeEvent`
   reducer. It's fire-and-forget and never blocks the agent.

2. **The ingestor** (`runner/ingestor.ts`) — the brain. It subscribes to
   `change_event`, re-parses the touched file with **tree-sitter**, diffs the
   result against that file's prior footprint with **graphology** to get the
   *minimal* delta (added/removed symbols, imports, dependencies), and pushes
   only what changed via `upsertNode` / `upsertEdge` / `deleteNode`. It runs
   **Louvain community detection** to assign each node a `domain` (the coloured
   clusters on the map). On startup it bootstraps the *entire* current
   architecture, and on restart it reconciles away anything that no longer
   exists on disk.

3. **The narrator** (`runner/narrator.ts`) — watches *structural* change events
   and asks Gemini for one terse, present-tense sentence ("a new clustering
   helper joins the high-level design module, in cluster-8"), writes it back via
   `setNarration`, and optionally synthesizes speech with Azure
   `gpt-4o-mini-tts` (embedded as a base64 `data:` URL so no audio host is
   needed). Calls are paced to respect the LLM rate limit.

The **client** (`client/`) is React + [`@xyflow/react`](https://reactflow.dev)
for the graph, **elkjs** (stress / force-directed layout) for the constellation
arrangement, and **motion** for the pulse animation. It subscribes to the
SpacetimeDB tables and renders:

- a **constellation** of files & symbols, coloured by domain cluster;
- a **pulse** ring on any node touched within the last few seconds, in the
  editing actor's colour;
- a **live activity feed** of narrated change events with actor attribution;
- presence + multiplayer cursors (multiple agents/humans show as coloured dots).

## Data model (SpacetimeDB module `server/src/index.ts`)

| table | purpose |
|-------|---------|
| `project` | one row per mapped codebase; holds a monotonic `lastSeq` |
| `session` | an agent/human connected to a project (label, colour, model) |
| `graph_node` | a file / symbol / external dependency (kind, label, domain, loc, x/y, `lastEditedBy`) |
| `graph_edge` | `contains` / `imports` / `uses` relationships |
| `change_event` | the ordered event log — every edit & structural change, with `summary`, `narration`, `audioUrl`, `diffStat`, actor |
| `cursor` | live per-session focus for multiplayer cursors |
| `gc_tick` | scheduled reducer for housekeeping |

Reducers are the only write path and are deterministic; ordering comes from a
server-assigned `seq` (via `bumpSeq`) so every client replays history identically.

## Run it yourself

```bash
# 0) publish the module (Maincloud, or a local `spacetime start`)
cd server && yes | spacetime publish --server maincloud amy-cartographer

# 1) client
cd ../client && npm install && npm run dev          # → http://localhost:5273
#    (for Maincloud: .env.production already sets VITE_USE_MAINCLOUD=1)

# 2) ingestor — point it at any TypeScript/JS project
cd ../runner && npm install --legacy-peer-deps
cat > .env <<EOF
SPACETIMEDB_URI=wss://maincloud.spacetimedb.com
MODULE_NAME=amy-cartographer
PROJECT_ROOT=/absolute/path/to/your/project
PROJECT_NAME=My Project
EOF
npm run ingestor

# 3) narrator (optional; needs GEMINI_API_KEY in env)
PROJECT_ID=1 NARRATOR_AUDIO_MODE=none npm run narrator
#    add AZURE_API_KEY + NARRATOR_AUDIO_MODE=data for spoken narration
```

Then wire the capture hook into the project you're letting the agent edit, in
its `.claude/settings.json`:

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Edit|Write|MultiEdit|NotebookEdit",
        "hooks": [
          {
            "type": "command",
            "command": "SPACETIMEDB_URI=wss://maincloud.spacetimedb.com MODULE_NAME=amy-cartographer PROJECT_ROOT=/absolute/path/to/your/project npx tsx /absolute/path/to/runner/hooks/capture-cartographer-event.ts"
          }
        ]
      }
    ]
  }
}
```

Now every edit the agent makes flows onto the live map.

## Status

Working end-to-end and deployed: capture → ingest → live graph → render →
narrate, all verified in the browser (a live add/remove of a function makes a
node appear/disappear, pulse, re-cluster, and narrate within seconds).
Bootstrapped maps of ~220 nodes / ~250 edges render and update smoothly on
Maincloud.

**Roadmap:** spoken-audio narration on by default, agent-vs-agent cursor races,
and a Remotion exporter that replays a whole session's `change_event` log as a
narrated time-lapse video.

## Stack

SpacetimeDB 2.4.1 (TS server module + TS/React SDK) · React + @xyflow/react ·
elkjs · motion · tree-sitter · graphology + graphology-communities-louvain ·
Gemini (narration) · Azure gpt-4o-mini-tts (speech) · Vite · Vercel.
