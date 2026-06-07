import { useEffect, useRef, useState } from 'react';
import ELK, { type ElkNode, type ElkExtendedEdge } from 'elkjs/lib/elk.bundled.js';
import type { GraphNode, GraphEdge } from '../module_bindings/types';

export interface XY {
  x: number;
  y: number;
}

export type PositionMap = Record<string, XY>;

// One shared ELK engine (spins up a web worker internally in the browser).
const elk = new ELK();

// Approximate rendered node sizes so ELK reserves room. Containers (modules /
// services) get more vertical breathing space than leaf files.
const NODE_W = 188;
const NODE_H = 56;

// Stress (force-directed) layout: spreads the graph into an organic 2D
// "constellation" where densely-connected files/symbols pull into the same
// region — which lines up with the Louvain domain clusters the ingestor colours.
// This reads as an architecture MAP rather than the tall flow-chart that the
// layered algorithm produces for a shallow file→symbol hierarchy.
const LAYOUT_OPTIONS: Record<string, string> = {
  'elk.algorithm': 'stress',
  'elk.stress.desiredEdgeLength': '150',
  'elk.stress.epsilon': '0.0001',
  'elk.spacing.nodeNode': '80',
  'elk.stress.dimension': 'XY',
};

/**
 * Run an elkjs "layered" layout over the current node/edge set, debounced so a
 * burst of graph updates only triggers one relayout. Prior positions are seeded
 * back into ELK so the map stays visually stable as it grows (nodes don't jump).
 *
 * Returns a nodeKey -> {x,y} map. Until the first layout completes, falls back to
 * each node's last persisted (x,y) so the graph never renders fully stacked.
 */
export function useElkLayout(
  nodes: GraphNode[],
  edges: GraphEdge[],
  debounceMs = 220
): PositionMap {
  const [positions, setPositions] = useState<PositionMap>({});
  const positionsRef = useRef<PositionMap>({});
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runId = useRef(0);

  // A cheap signature of graph topology + node count. We relayout when the set
  // of nodes/edges changes, not when an existing node's loc/label changes.
  const topoSig =
    nodes
      .map((n) => `${n.nodeKey}:${n.parentKey ?? ''}`)
      .sort()
      .join('|') +
    '##' +
    edges
      .map((e) => `${e.srcKey}>${e.dstKey}`)
      .sort()
      .join('|');

  useEffect(() => {
    if (nodes.length === 0) {
      setPositions({});
      positionsRef.current = {};
      return;
    }

    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const myRun = ++runId.current;

      const elkNodes: ElkNode[] = nodes.map((n) => {
        const prior = positionsRef.current[n.nodeKey];
        const seeded =
          prior ?? (n.x || n.y ? { x: n.x, y: n.y } : undefined);
        return {
          id: n.nodeKey,
          width: NODE_W,
          height: NODE_H,
          // Seed prior coordinates so the incremental layout keeps things put.
          ...(seeded ? { x: seeded.x, y: seeded.y } : {}),
        };
      });

      const elkEdges: ElkExtendedEdge[] = edges.map((e, i) => ({
        id: `${e.edgeKey}#${i}`,
        sources: [e.srcKey],
        targets: [e.dstKey],
      }));

      const graph: ElkNode = {
        id: 'root',
        layoutOptions: LAYOUT_OPTIONS,
        children: elkNodes,
        edges: elkEdges,
      };

      elk
        .layout(graph)
        .then((laid) => {
          // A newer relayout may have started while we were computing.
          if (myRun !== runId.current) return;
          const next: PositionMap = {};
          for (const child of laid.children ?? []) {
            next[child.id] = { x: child.x ?? 0, y: child.y ?? 0 };
          }
          positionsRef.current = next;
          setPositions(next);
        })
        .catch((err) => {
          // eslint-disable-next-line no-console
          console.error('[cartographer] elk layout failed', err);
        });
    }, debounceMs);

    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topoSig, debounceMs]);

  return positions;
}
