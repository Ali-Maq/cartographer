# Cartographer — 2-Minute Demo Script + Shot List

**Tagline:** *Watch software draw itself.*
**Live app:** https://cartographer-pi.vercel.app

**Recording setup:** one person, full-screen screen share. Two windows pre-arranged: (A) browser on the live app, (B) a terminal running Claude Code in the repo. Optionally a second (incognito) browser window for the multiplayer beat. Unmute the narration speaker before starting.

## Pre-flight (don't record)
- Open the live app; wait until the status pill reads **live** and the map auto-fits (~220 nodes).
- Click once on the page to unlock audio autoplay (speaker icon should be 🔈/🔊, not 🔇).
- Have a target file open in Claude Code and a one-line prompt ready (e.g. "add a small helper `formatLabel` to this file").
- Optional: open a second browser window to the same URL so two viewer cursors exist.

## Timed beats

| Time | On screen | Do | Voiceover |
|------|-----------|----|-----------|
| 0:00–0:15 | Wide pan of the constellation, green **live** pill | Slow drag across clusters, no clicking | "This is a real codebase — drawn as a living map." / "Every dot is a file or function. Every color, a domain." |
| 0:15–0:30 | Hover nodes; point at stats row | Hover 2–3 nodes; point at node/edge/agent counts | "Two hundred-plus nodes, drawn straight from the source." / "Nothing was hand-placed. The code mapped itself." |
| 0:30–1:00 | Claude Code edit → map | Submit the prompt, snap back to the map; a node fades in, **pulses**, edges connect, cluster re-forms; Activity feed + narration audio fire | "Now I ask the agent to add a function." / "Watch — a new node appears and pulses into place." / *(let the narrator's line play)* "It re-clustered, and described its own change." |
| 1:00–1:25 | Colored cursors; Presence list; agents = 3 | Move your cursor over nodes; bring in the 2nd browser; point at the agent's cursor on the edited node | "Everyone shares one map — humans and the agent." / "The agent's cursor hops to whatever it just touched." / "You can literally see where the AI is working." |
| 1:25–1:50 | Live map; optional dashboard flash | Land another small edit; let realtime speak | "No polling, no custom socket layer." / "The architecture graph *is* the database — every node a row." / "A reducer runs, every viewer updates the same instant." / "SpacetimeDB is the realtime backend." |
| 1:50–2:00 | Pull back to the whole glowing constellation | Stop interacting; hold | "Cartographer. Watch software draw itself." |

## Voiceover (clean read-through)
1. This is a real codebase — drawn as a living map.
2. Every dot is a file or function. Every color, a domain.
3. Two hundred-plus nodes, drawn straight from the source.
4. Nothing was hand-placed. The code mapped itself.
5. Now I ask the agent to add a function.
6. Watch — a new node appears and pulses into place.
7. It re-clustered, and described its own change.
8. Everyone shares one map — humans and the agent.
9. The agent's cursor hops to whatever it just touched.
10. You can literally see where the AI is working.
11. No polling, no custom socket layer.
12. The architecture graph *is* the database — every node a row.
13. A reducer runs, every viewer updates the same instant.
14. SpacetimeDB is the realtime backend.
15. Cartographer. Watch software draw itself.

## Tips
- Submit the edit a beat *before* cutting to the map so the node appearance lands on camera.
- Let one narration clip play in full during 0:30–1:00 instead of talking over it.
- The 2nd browser window ticks **agents** to 3 — a clean multiplayer shot.
- The map auto-fits on first load only, so live updates won't jerk the view.
- Safety net: even without a live edit, the bootstrap map (~220 nodes) + existing Activity feed carry the story.
