import { describe, expect, it } from 'vitest';
import { DependencyGraph } from '../graph/DependencyGraph.js';
import { Confidence, type EdgeKind } from '../model/graph.js';
import { nodeId, type NodeId } from '../model/ids.js';
import { diagnoseMiss } from './MissDiagnosis.js';

function graph(files: Record<string, boolean>, edges: Array<[NodeId, NodeId, EdgeKind?, boolean?]>): DependencyGraph {
  const g = new DependencyGraph();
  for (const [path, isTest] of Object.entries(files)) {
    g.addNode({ id: nodeId.file(path), kind: 'file', path, contentHash: 'x', isTest, hasSideEffects: false });
  }
  for (const [from, to, kind = 'IMPORTS', typeOnly] of edges) {
    g.addEdge({ from, to, kind, confidence: Confidence.certain, ownerFile: from, ...(typeOnly ? { typeOnly } : {}) });
  }
  return g;
}
const f = nodeId.file;
const s = nodeId.symbol;

describe('diagnoseMiss', () => {
  it('unrecognized: not a test file to depwave (or not in the graph at all)', () => {
    const g = graph({ 'e2e/x.ts': false }, []);
    expect(diagnoseMiss('e2e/x.ts', g, [], [])).toMatchObject({ kind: 'unrecognized' });
    expect(diagnoseMiss('gone.test.ts', g, [], [])).toMatchObject({ kind: 'unrecognized' });
  });

  it('narrowed: the test reaches a changed file as a whole, through symbols too, but symbol analysis ruled it out', () => {
    // t.test.ts calls b#helper; b.ts's file node owns another symbol that imports the changed c.ts.
    const g = graph({ 't.test.ts': true, 'b.ts': false, 'c.ts': false }, [
      [s('t.test.ts', '<module>'), s('b.ts', 'helper'), 'CALLS'],
      [f('t.test.ts'), s('t.test.ts', '<module>'), 'PART_OF'],
      [f('b.ts'), s('b.ts', 'other'), 'PART_OF'],
      [s('b.ts', 'other'), f('c.ts')],
    ]);
    expect(diagnoseMiss('t.test.ts', g, ['c.ts'], [])).toEqual({ path: 't.test.ts', kind: 'narrowed', reaches: 3, reachesChanged: ['c.ts'], unresolved: [] });
  });

  it('unresolved: an import on the way could not be resolved', () => {
    const g = graph({ 't.test.ts': true, 'loader.ts': false }, [[f('t.test.ts'), f('loader.ts')]]);
    const open = { from: 'loader.ts', specifier: './plugins/x', reason: 'not found' };
    const elsewhere = { from: 'other.ts', specifier: './y', reason: 'not found' };
    expect(diagnoseMiss('t.test.ts', g, ['plugins/x.ts'], [open, elsewhere])).toMatchObject({ kind: 'unresolved', reaches: 2, unresolved: [open] });
  });

  it('no-path: nothing it reaches changed, every import resolved; type-only and package edges are not followed', () => {
    const g = graph({ 't.test.ts': true, 'a.ts': false, 'types.ts': false }, [
      [f('t.test.ts'), f('a.ts')],
      [f('t.test.ts'), f('types.ts'), 'IMPORTS', true],
      [f('a.ts'), nodeId.package('pkg'), 'DEPENDS_ON'],
    ]);
    expect(diagnoseMiss('t.test.ts', g, ['types.ts'], [])).toEqual({ path: 't.test.ts', kind: 'no-path', reaches: 2, reachesChanged: [], unresolved: [] });
  });

  it('survives import cycles', () => {
    const g = graph({ 't.test.ts': true, 'a.ts': false, 'b.ts': false }, [
      [f('t.test.ts'), f('a.ts')],
      [f('a.ts'), f('b.ts')],
      [f('b.ts'), f('a.ts')],
    ]);
    expect(diagnoseMiss('t.test.ts', g, [], [])).toMatchObject({ kind: 'no-path', reaches: 3 });
  });
});
