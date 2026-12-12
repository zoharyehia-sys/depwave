import type { EdgeKind, GraphEdge, GraphNode } from '../model/graph.js';
import { nodeId, parseNodeId, type NodeId } from '../model/ids.js';
import type { UnresolvedImport } from '../model/impact.js';
import type { MissDiagnosis } from '../model/shadow.js';

/** What a diagnosis needs from a graph: the dependencies of a node. `DependencyGraph` has it. */
export interface ForwardGraph {
  node(id: NodeId): GraphNode | undefined;
  outEdges(id: NodeId): Iterable<GraphEdge>;
}

/** Package structure, not code dependencies. */
const SKIP: ReadonlySet<EdgeKind> = new Set(['CONTAINS', 'DEPENDS_ON']);

/**
 * Follows everything a test file depends on, as whole files: from a file to its symbols and module scope, and along
 * every runtime edge out of them. Type-only edges are skipped, as the impact walk skips them.
 */
export function diagnoseMiss(path: string, graph: ForwardGraph, changedFiles: readonly string[], unresolved: readonly UnresolvedImport[]): MissDiagnosis {
  const start = nodeId.file(path);
  const node = graph.node(start);
  if (node?.kind !== 'file' || !node.isTest) return { path, kind: 'unrecognized', reaches: 0, reachesChanged: [], unresolved: [] };

  const files = new Set<string>();
  const seen = new Set<NodeId>([start]);
  const queue: NodeId[] = [start];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    const parsed = parseNodeId(id);
    if (parsed.kind === 'file' || parsed.kind === 'symbol') files.add(parsed.target);
    // Whole files: reaching one symbol of a file counts as depending on all of it (its file node has PART_OF edges).
    const file = parsed.kind === 'symbol' ? nodeId.file(parsed.target) : undefined;
    if (file !== undefined && !seen.has(file) && graph.node(file)) {
      seen.add(file);
      queue.push(file);
    }
    for (const edge of graph.outEdges(id)) {
      if (SKIP.has(edge.kind) || edge.typeOnly || seen.has(edge.to)) continue;
      seen.add(edge.to);
      queue.push(edge.to);
    }
  }

  const changed = new Set(changedFiles);
  const reachesChanged = [...files].filter((f) => changed.has(f)).sort();
  const open = unresolved.filter((u) => files.has(u.from));
  const kind = reachesChanged.length > 0 ? 'narrowed' : open.length > 0 ? 'unresolved' : 'no-path';
  return { path, kind, reaches: files.size, reachesChanged, unresolved: open };
}
