import { useStore, type ReactFlowState } from '@xyflow/react';
import { AnimatePresence, motion } from 'motion/react';
import type { Cursor } from '../module_bindings/types';
import type { PositionMap } from './useElkLayout';

interface CursorOverlayProps {
  cursors: Cursor[];
  /** layout positions keyed by nodeKey (graph coordinates, pre-transform) */
  positions: PositionMap;
}

const NODE_W = 188;
const NODE_H = 56;

// Selector for the current viewport transform [x, y, zoom].
const transformSelector = (s: ReactFlowState) => s.transform;

/**
 * Presence layer: render a labeled flag at each online cursor's focused node.
 * We read React Flow's live viewport transform so the flags track pan/zoom, and
 * place each flag at the node's layout coordinate. Cursors with no focused node
 * (or pointing at an unknown node) are skipped.
 */
export function CursorOverlay({ cursors, positions }: CursorOverlayProps) {
  const [tx, ty, zoom] = useStore(transformSelector);

  const placed = cursors
    .map((c) => {
      const key = c.activeNodeKey ?? undefined;
      if (!key) return null;
      const p = positions[key];
      if (!p) return null;
      // Anchor at the top-right corner of the node, in screen space.
      const screenX = (p.x + NODE_W) * zoom + tx;
      const screenY = p.y * zoom + ty;
      return { cursor: c, x: screenX, y: screenY };
    })
    .filter((v): v is { cursor: Cursor; x: number; y: number } => v !== null);

  return (
    <div className="carto-cursor-layer">
      <AnimatePresence>
        {placed.map(({ cursor, x, y }) => (
          <motion.div
            key={cursor.sessionId.toString()}
            className="carto-cursor"
            initial={{ opacity: 0, y: y - 6, x }}
            animate={{ opacity: 1, x, y }}
            exit={{ opacity: 0 }}
            transition={{ type: 'spring', stiffness: 380, damping: 32 }}
            style={{ left: 0, top: 0 }}
          >
            <span
              className="carto-cursor__pin"
              style={{ background: cursor.color, boxShadow: `0 0 10px ${cursor.color}` }}
            />
            <span
              className="carto-cursor__label"
              style={{ borderColor: cursor.color, color: cursor.color }}
            >
              {cursor.label}
            </span>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}
