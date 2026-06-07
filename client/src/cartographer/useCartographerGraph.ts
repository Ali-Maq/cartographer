import { useMemo } from 'react';
import { useTable } from 'spacetimedb/react';
import { tables } from '../module_bindings';
import type {
  Project,
  Session,
  GraphNode,
  GraphEdge,
  ChangeEvent,
  Cursor,
} from '../module_bindings/types';

export interface CartographerGraph {
  ready: boolean;
  /** The active project — the FIRST project row, by ascending id. */
  project: Project | undefined;
  projects: readonly Project[];
  sessions: readonly Session[];
  /** Non-deleted nodes for the active project. */
  nodes: GraphNode[];
  /** Non-deleted edges for the active project. */
  edges: GraphEdge[];
  /** change_event rows for the active project, newest first. */
  events: ChangeEvent[];
  /** Online cursors for the active project. */
  cursors: Cursor[];
}

// u64 fields arrive as bigint. Helper to compare safely whether the runtime
// hands us bigint or number.
function asBig(v: unknown): bigint {
  return typeof v === 'bigint' ? v : BigInt(v as number);
}

/**
 * Subscribe to all Cartographer tables and shape them into the active project's
 * live graph. We pick the FIRST project row (lowest id) as the active project,
 * then filter the rest of the data to it client-side. Subscriptions are broad
 * (whole tables) because the dataset is small and we want every viewer to see
 * the same map without per-project subscription churn.
 */
export function useCartographerGraph(): CartographerGraph {
  const [projects, projectsReady] = useTable(tables.project);
  const [sessions] = useTable(tables.session);
  const [allNodes, nodesReady] = useTable(tables.graphNode);
  const [allEdges, edgesReady] = useTable(tables.graphEdge);
  const [allEvents] = useTable(tables.changeEvent);
  const [allCursors] = useTable(tables.cursor);

  // Active project = lowest id (the first one created).
  const project = useMemo(() => {
    if (projects.length === 0) return undefined;
    return [...projects].sort((a, b) => (asBig(a.id) < asBig(b.id) ? -1 : 1))[0];
  }, [projects]);

  const projectId = project ? asBig(project.id) : undefined;

  const nodes = useMemo(() => {
    if (projectId === undefined) return [];
    return allNodes.filter(
      (n) => !n.deleted && asBig(n.projectId) === projectId
    );
  }, [allNodes, projectId]);

  const edges = useMemo(() => {
    if (projectId === undefined) return [];
    // Keep only edges whose endpoints both exist (avoid dangling React Flow edges).
    const keys = new Set(nodes.map((n) => n.nodeKey));
    return allEdges.filter(
      (e) =>
        !e.deleted &&
        asBig(e.projectId) === projectId &&
        keys.has(e.srcKey) &&
        keys.has(e.dstKey)
    );
  }, [allEdges, projectId, nodes]);

  const events = useMemo(() => {
    if (projectId === undefined) return [];
    return allEvents
      .filter((ev) => asBig(ev.projectId) === projectId)
      .sort((a, b) => (asBig(b.seq) < asBig(a.seq) ? -1 : 1)); // newest first
  }, [allEvents, projectId]);

  const cursors = useMemo(() => {
    if (projectId === undefined) return [];
    return allCursors.filter(
      (c) => c.online && asBig(c.projectId) === projectId
    );
  }, [allCursors, projectId]);

  const sessionsForProject = useMemo(() => {
    if (projectId === undefined) return [];
    return sessions.filter((s) => asBig(s.projectId) === projectId);
  }, [sessions, projectId]);

  return {
    ready: projectsReady && nodesReady && edgesReady,
    project,
    projects,
    sessions: sessionsForProject,
    nodes,
    edges,
    events,
    cursors,
  };
}
