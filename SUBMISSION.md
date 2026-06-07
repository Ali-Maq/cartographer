# Cartographer — Hackathon Submission

**SpacetimeDB Launchpad Hackathon (NYC, a16z Tech Week) · June 7, 2026**

- **Live demo:** https://cartographer-pi.vercel.app
- **Code:** https://github.com/Ali-Maq/cartographer
- **Backend:** SpacetimeDB module `amy-cartographer` on Maincloud — https://spacetimedb.com/amy-cartographer

---

## Summary

**Cartographer — watch your software draw itself as an AI agent builds it.**

### The Problem
When an AI agent writes code, you stop reading every diff — and you lose your mental model of the system. Files appear, modules wire together, whole subsystems reshape, and you're left scrolling a chat log trying to reconstruct what your codebase even *is* now. The faster the agent moves, the blinder you get.

### The Solution
Cartographer is a live, narrated, multiplayer architecture map for AI-agent coding sessions. As Claude Code or Codex edits a codebase, each change becomes a structural delta on a graph: nodes appear, dependencies connect, domain clusters re-form, a narrator describes what just happened in one terse sentence, and every agent and human shows up as a colored cursor. You watch the architecture evolve in real time instead of reading diffs.

### How it uses SpacetimeDB
The architecture graph *is* live shared state. Every node, edge, change event, session, and cursor is a row in a SpacetimeDB table (`graph_node`, `graph_edge`, `change_event`, `cursor`, `session`). Deterministic reducers are the only write path, and a per-project monotonic `seq` guarantees identical replay order across all clients. A capture hook fires change events; an ingestor re-parses the touched file with tree-sitter, diffs against the prior footprint, and pushes minimal `upsertNode`/`upsertEdge`/`deleteNode` calls plus Louvain community detection for colored domains; a narrator writes `setNarration`. Every viewer subscribes to the same tables, so the map updates the instant a reducer runs — SpacetimeDB *is* the realtime backend. No polling, no bespoke websocket layer.

### What's live and verified
Live at **https://cartographer-pi.vercel.app** (module `amy-cartographer` on Maincloud). Verified end-to-end: bootstrap pushes **~220 nodes / ~250 edges**; live add/remove of a function makes a node appear, pulse, re-cluster, and narrate within seconds; two independent browser viewers see each other's cursors plus the agent's (agents = 3); zero SDK cache errors.

---

## Why This Wins

### Hard Gates
- **SpacetimeDB is the primary backend — MET.** The architecture graph isn't *stored* in SpacetimeDB, it *is* SpacetimeDB: every node, edge, change event, session, and cursor is a row, and the module's deterministic reducers are the only write path. No bespoke websocket layer, no polling, no secondary datastore.
- **Hosted & working — MET.** Module on Maincloud, client on Vercel, full pipeline verified live.

### Core Criteria
- **Innovation.** Makes a codebase *draw itself live* while an AI agent edits it — a new category, born from treating the architecture graph as shared realtime state. Capture is a Claude Code `PostToolUse` hook firing `recordChangeEvent` fire-and-forget, so the agent is observed without ever being blocked.
- **UX.** A constellation of domain-colored clusters (elkjs force-directed + Louvain) with auto-fit; nodes pulse-on-edit (`motion`); a live narrated activity feed; multiplayer cursors for every viewer and the agent.
- **Completeness.** A full four-process system — capture hook, ingestor, narrator, React client over one module. The ingestor diffs with graphology to push only minimal deltas, bootstraps the whole architecture on startup, and reconciles deletions on restart. Monotonic `seq` gives deterministic cross-client replay; a `gc_tick` handles housekeeping.
- **Use of sponsor tech.** SpacetimeDB 2.4.1 used as intended — deterministic reducers as the sole write path, subscriptions as realtime fan-out, monotonic per-project sequence for deterministic replay, three Node SDK clients + a React SDK client coordinating through one module.

### Bonus Factors
- **Real-time.** A live function add/remove produces appear + pulse + re-cluster + narration within seconds; a second browser sees it instantly via subscriptions.
- **Beautiful.** Louvain clusters as a force-directed constellation, motion pulses, multiplayer cursors, auto-fit — a living map, not a UML dump.
- **LLM integration.** Gemini narrates each structural delta in real time (`setNarration`); optional Azure `gpt-4o-mini-tts` ships narrated *audio* with no audio host (base64 data URL via `setAudioUrl`). The LLM is load-bearing and itself shared, replayable state.

### Prizes Targeted
- **Grand Prize** — hits all four criteria + all three bonus factors with one coherent product, and uniquely shows what SpacetimeDB *unlocks* rather than using it as a CRUD store.
- **Best Use of LLMs** — two LLMs in distinct, non-decorative roles, wired through reducers so narration is shared, replayable state.
- **Best Web App** — a polished, beautiful, multiplayer, real-time React app a stranger can open and immediately understand.

---

## Stack
SpacetimeDB 2.4.1 (TS server module + TS/React SDK) · React + @xyflow/react · elkjs · motion · tree-sitter · graphology + graphology-communities-louvain · Gemini (narration) · Azure gpt-4o-mini-tts (speech) · Vite · Vercel.

See [`README.md`](./README.md) for how it works and how to run it, and [`DEMO_SCRIPT.md`](./DEMO_SCRIPT.md) for the 2-minute demo walkthrough.
