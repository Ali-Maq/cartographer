// graph.ts
// ----------------------------------------------------------------------------
// The in-memory structural model of the project, backed by a graphology
// MultiDirectedGraph. The ingestor feeds it parsed files; it answers with the
// MINIMAL delta (added/removed nodes + edges) versus the prior state of THAT
// file, so the ingestor only has to push what actually changed to SpacetimeDB.
//
// NODE KEYS (stable, project-relative):
//   file:    <relPath>                       e.g. 'client/src/App.tsx'
//   symbol:  <relPath>#<name>                e.g. 'client/src/App.tsx#App'
//   external:  ext:<package>                 e.g. 'ext:react'
//
// EDGE KEYS:
//   contains: <fileKey>=>contains=><symbolKey>     file -> its symbols
//   imports:  <fileKey>=>imports=><targetFileKey>  file -> file it imports
//   uses:     <fileKey>=>uses=><externalKey>       file -> npm package it imports
//
// Community detection (graphology-communities-louvain) is exposed so the
// ingestor can assign a `domain` to each node for the map's coloured clusters.
// ----------------------------------------------------------------------------

import { MultiDirectedGraph } from 'graphology';
import louvain from 'graphology-communities-louvain';
import type { ParsedFile, SymbolKind } from './extractor';

export type NodeKind = 'file' | SymbolKind | 'external';
export type EdgeKind = 'contains' | 'imports' | 'uses';

export interface GNode {
  nodeKey: string;
  kind: NodeKind;
  label: string;
  parentKey?: string;
  lang?: string;
  loc: number;
}

export interface GEdge {
  edgeKey: string;
  srcKey: string;
  dstKey: string;
  kind: EdgeKind;
  weight: number;
}

export interface FileDelta {
  // ALL of the file's current nodes — emitted every parse so the DB upsert keeps
  // loc/label fresh. Use this to write to SpacetimeDB.
  addedNodes: GNode[];
  // GENUINELY-new nodes only (in next, not in prev). Use this for narration /
  // summaries so we describe what actually appeared, not what was re-touched.
  freshNodes: GNode[];
  removedNodes: string[]; // nodeKeys
  addedEdges: GEdge[]; // already genuinely-new (only emitted when not in prev)
  removedEdges: string[]; // edgeKeys
}

const EMPTY_DELTA = (): FileDelta => ({
  addedNodes: [],
  freshNodes: [],
  removedNodes: [],
  addedEdges: [],
  removedEdges: [],
});

// What the graph believes a single file currently contributes. We keep this so a
// re-parse can be diffed against the file's own previous footprint without
// touching other files' nodes/edges.
interface FileFootprint {
  nodeKeys: Set<string>; // file node + its symbol nodes
  edgeKeys: Set<string>; // contains/imports/uses edges originating from this file
}

export function fileKeyFor(relPath: string): string {
  return normalizeRel(relPath);
}
export function symbolKeyFor(relPath: string, name: string): string {
  return `${normalizeRel(relPath)}#${name}`;
}
export function externalKeyFor(pkg: string): string {
  return `ext:${pkg}`;
}

function normalizeRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

export class ProjectGraph {
  private g = new MultiDirectedGraph();
  // Per-file footprints, so re-parsing a file only diffs that file.
  private files = new Map<string, FileFootprint>();
  // Reverse map external -> files using it, so we only drop an external node
  // once nothing imports it anymore.
  private externalRefs = new Map<string, Set<string>>();

  /**
   * Apply a freshly parsed file and return the delta vs its prior footprint.
   * `loc` is the file's current line count (the ingestor computes it from the
   * raw source); `lang` is a short language tag (e.g. 'ts', 'tsx').
   */
  applyFileUpdate(
    relPath: string,
    parsed: ParsedFile,
    opts: { lang?: string; loc?: number } = {}
  ): FileDelta {
    const { lang, loc = 0 } = opts;
    const file = fileKeyFor(relPath);
    const prev = this.files.get(file) ?? { nodeKeys: new Set(), edgeKeys: new Set() };

    // Build the file's NEW footprint.
    const nextNodes = new Map<string, GNode>();
    const nextEdges = new Map<string, GEdge>();

    // 1) the file node itself.
    nextNodes.set(file, {
      nodeKey: file,
      kind: 'file',
      label: baseName(relPath),
      lang,
      loc,
    });

    // 2) symbols declared in the file -> nodes + `contains` edges.
    for (const sym of parsed.symbols) {
      const sk = symbolKeyFor(relPath, sym.name);
      nextNodes.set(sk, {
        nodeKey: sk,
        kind: sym.kind,
        label: sym.name,
        parentKey: file,
        lang,
        loc: 0,
      });
      const ek = `${file}=>contains=>${sk}`;
      nextEdges.set(ek, {
        edgeKey: ek,
        srcKey: file,
        dstKey: sk,
        kind: 'contains',
        weight: 1,
      });
    }

    // 3) imports -> edges to other file nodes (local) or external pkg nodes.
    for (const imp of parsed.imports) {
      if (imp.external) {
        const ek2 = externalKeyFor(imp.resolved);
        nextNodes.set(ek2, {
          nodeKey: ek2,
          kind: 'external',
          label: imp.resolved,
          loc: 0,
        });
        const edgeKey = `${file}=>uses=>${ek2}`;
        nextEdges.set(edgeKey, {
          edgeKey,
          srcKey: file,
          dstKey: ek2,
          kind: 'uses',
          weight: 1,
        });
      } else {
        const target = fileKeyFor(imp.resolved); // path without ext
        const edgeKey = `${file}=>imports=>${target}`;
        nextEdges.set(edgeKey, {
          edgeKey,
          srcKey: file,
          dstKey: target,
          kind: 'imports',
          weight: 1,
        });
        // We do NOT create the target file node here — it will appear when that
        // file is itself parsed. The edge can still render (clients tolerate a
        // dangling dst until the file shows up).
      }
    }

    // ---- diff next vs prev ----
    const delta = EMPTY_DELTA();
    const prevNodeKeys = prev.nodeKeys;
    const prevEdgeKeys = prev.edgeKeys;
    const nextNodeKeys = new Set(nextNodes.keys());
    const nextEdgeKeys = new Set(nextEdges.keys());

    // Added / changed nodes: anything in next. We always emit nodes in `next`
    // (file loc may have changed even if the symbol set didn't), but external
    // nodes are only emitted on first appearance to avoid churn.
    for (const [key, n] of nextNodes) {
      if (n.kind === 'external') {
        const wasReferenced = this.externalRefs.has(key) && this.externalRefs.get(key)!.size > 0;
        if (!wasReferenced) {
          delta.addedNodes.push(n);
          delta.freshNodes.push(n); // first appearance of this external dep
        }
        this.addExternalRef(key, file);
      } else {
        // file + symbol nodes: emit (upsert) every time so loc/label stay fresh,
        // but only count as "fresh" if this nodeKey wasn't in the prior footprint.
        delta.addedNodes.push(n);
        if (!prevNodeKeys.has(key)) delta.freshNodes.push(n);
      }
    }

    // Removed nodes: in prev, not in next. For external nodes only remove when
    // no other file still references them.
    for (const key of prevNodeKeys) {
      if (nextNodeKeys.has(key)) continue;
      if (key.startsWith('ext:')) {
        this.removeExternalRef(key, file);
        if (!this.externalRefs.get(key)?.size) {
          delta.removedNodes.push(key);
          this.externalRefs.delete(key);
        }
      } else {
        delta.removedNodes.push(key);
      }
    }

    // Added edges: in next, not in prev.
    for (const [key, e] of nextEdges) {
      if (!prevEdgeKeys.has(key)) delta.addedEdges.push(e);
    }
    // Removed edges: in prev, not in next.
    for (const key of prevEdgeKeys) {
      if (!nextEdgeKeys.has(key)) delta.removedEdges.push(key);
    }

    // ---- commit to the live graphology graph ----
    // Remove dropped nodes/edges first, then add/merge new ones.
    for (const key of delta.removedEdges) this.dropEdge(key);
    for (const key of delta.removedNodes) this.dropNode(key);
    for (const n of delta.addedNodes) this.mergeNode(n);
    for (const e of delta.addedEdges) this.mergeEdge(e);

    // Record the file's new footprint.
    this.files.set(file, { nodeKeys: nextNodeKeys, edgeKeys: nextEdgeKeys });

    return delta;
  }

  /** A file was deleted entirely — drop all of its nodes/edges. */
  removeFile(relPath: string): FileDelta {
    const file = fileKeyFor(relPath);
    const prev = this.files.get(file);
    const delta = EMPTY_DELTA();
    if (!prev) return delta;

    for (const key of prev.edgeKeys) {
      delta.removedEdges.push(key);
      this.dropEdge(key);
    }
    for (const key of prev.nodeKeys) {
      if (key.startsWith('ext:')) {
        this.removeExternalRef(key, file);
        if (!this.externalRefs.get(key)?.size) {
          delta.removedNodes.push(key);
          this.externalRefs.delete(key);
        }
      } else {
        delta.removedNodes.push(key);
        this.dropNode(key);
      }
    }
    this.files.delete(file);
    return delta;
  }

  /**
   * Run Louvain community detection over the current graph and return a
   * nodeKey -> domain ('cluster-N') map. Cheap enough to call after each
   * structural change for a hackathon-scale project.
   */
  detectDomains(): Map<string, string> {
    const out = new Map<string, string>();
    if (this.g.order === 0) return out;
    try {
      const communities = louvain(this.g); // { nodeKey: communityId }
      for (const [nodeKey, cid] of Object.entries(communities)) {
        out.set(nodeKey, `cluster-${cid}`);
      }
    } catch {
      // Louvain can throw on degenerate graphs (e.g. all-isolated nodes) — just
      // skip domain assignment in that case.
    }
    return out;
  }

  /** Current node count (handy for logging). */
  get nodeCount(): number {
    return this.g.order;
  }
  get edgeCount(): number {
    return this.g.size;
  }

  /** Does the live graph currently contain this node / edge key? Used by the
   * ingestor to reconcile DB rows against the on-disk truth after a restart. */
  hasNode(key: string): boolean {
    return this.g.hasNode(key) && !this.g.getNodeAttribute(key, 'placeholder');
  }
  hasEdge(key: string): boolean {
    return this.g.hasEdge(key);
  }

  // --- graphology mutation helpers (idempotent) ---
  private mergeNode(n: GNode): void {
    if (this.g.hasNode(n.nodeKey)) {
      this.g.mergeNodeAttributes(n.nodeKey, { ...n });
    } else {
      this.g.addNode(n.nodeKey, { ...n });
    }
  }
  private mergeEdge(e: GEdge): void {
    // Ensure both endpoints exist so louvain doesn't choke; create lightweight
    // placeholders for not-yet-parsed import targets.
    this.ensureNode(e.srcKey);
    this.ensureNode(e.dstKey);
    if (!this.g.hasEdge(e.edgeKey)) {
      this.g.addDirectedEdgeWithKey(e.edgeKey, e.srcKey, e.dstKey, {
        kind: e.kind,
        weight: e.weight,
      });
    } else {
      this.g.setEdgeAttribute(e.edgeKey, 'weight', e.weight);
    }
  }
  private ensureNode(key: string): void {
    if (!this.g.hasNode(key)) this.g.addNode(key, { nodeKey: key, placeholder: true });
  }
  private dropNode(key: string): void {
    if (this.g.hasNode(key)) this.g.dropNode(key);
  }
  private dropEdge(key: string): void {
    if (this.g.hasEdge(key)) this.g.dropEdge(key);
  }

  private addExternalRef(extKey: string, file: string): void {
    let set = this.externalRefs.get(extKey);
    if (!set) {
      set = new Set();
      this.externalRefs.set(extKey, set);
    }
    set.add(file);
  }
  private removeExternalRef(extKey: string, file: string): void {
    this.externalRefs.get(extKey)?.delete(file);
  }
}

// --- small utils ---
function baseName(p: string): string {
  const norm = p.replace(/\\/g, '/');
  return norm.slice(norm.lastIndexOf('/') + 1);
}
