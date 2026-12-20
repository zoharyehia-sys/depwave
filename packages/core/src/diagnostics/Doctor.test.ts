import { describe, expect, it } from 'vitest';
import { DependencyGraph } from '../graph/DependencyGraph.js';
import { Confidence } from '../model/graph.js';
import { nodeId } from '../model/ids.js';
import type { UnresolvedImport } from '../model/impact.js';
import type { Workspace } from '../model/workspace.js';
import { runDoctor, type DoctorInput } from './Doctor.js';

const f = (path: string) => nodeId.file(path);

/** One package "p" with the given test files (plain files otherwise), owned by it. */
function graph(testFiles: string[], plainFiles: string[] = []): DependencyGraph {
  const g = new DependencyGraph();
  g.addNode({ id: nodeId.package('p'), kind: 'package', name: 'p', root: 'p', manifestPath: 'p/package.json' });
  for (const path of [...testFiles, ...plainFiles]) {
    g.addNode({ id: f(path), kind: 'file', path, packageId: nodeId.package('p'), contentHash: '', isTest: testFiles.includes(path), hasSideEffects: false });
    g.addEdge({ from: nodeId.package('p'), to: f(path), kind: 'CONTAINS', confidence: Confidence.certain, ownerFile: f(path) });
  }
  return g;
}

const workspace = (deps: string[] = ['vitest'], warnings: string[] = []): Workspace => ({
  tools: ['pnpm'],
  packages: [{ name: 'p', root: 'p', manifestPath: 'p/package.json', dependencies: deps }],
  ...(warnings.length > 0 ? { warnings } : {}),
});

const GIT_OK = { ok: true as const, base: 'origin/main', head: 'HEAD', mergeBase: 'a'.repeat(40) };
const head = (overrides: Partial<NonNullable<DoctorInput['head']>> = {}): NonNullable<DoctorInput['head']> => ({
  workspace: workspace(),
  graph: graph(['p/a.test.ts']),
  unresolved: [],
  ...overrides,
});

describe('runDoctor', () => {
  it('is safe when every check is clean', () => {
    const report = runDoctor({ git: GIT_OK, head: head(), cache: { enabled: false } });
    expect(report.verdict).toBe('safe');
    expect(report.checks.map((c) => [c.id, c.status])).toEqual([
      ['git', 'ok'],
      ['workspace', 'ok'],
      ['imports', 'ok'],
      ['tests', 'ok'],
      ['cache', 'ok'],
    ]);
  });

  it('is unsafe when git fails, but still runs the cache check', () => {
    const report = runDoctor({ git: { ok: false, error: "revision 'origin/main' not found" }, cache: { enabled: false } });
    expect(report.verdict).toBe('unsafe');
    expect(report.checks).toEqual([
      { id: 'git', status: 'error', summary: "revision 'origin/main' not found", details: [] },
      { id: 'cache', status: 'ok', summary: 'disabled (--no-cache)', details: [] },
    ]);
  });

  it('reports the merge-base failure without hiding what head alone could tell (e.g. an unfetched base in a shallow clone)', () => {
    const report = runDoctor({ git: { ok: false, error: 'shallow clone' }, head: head(), cache: { enabled: false } });
    expect(report.verdict).toBe('unsafe'); // git itself still fails the run
    expect(report.checks.find((c) => c.id === 'git')).toMatchObject({ status: 'error' });
    expect(report.checks.find((c) => c.id === 'tests')).toMatchObject({ status: 'ok' });
  });

  it('flags unresolved imports, dynamic ones called out separately, without failing the run', () => {
    const unresolved: UnresolvedImport[] = [
      { from: 'p/a.ts', specifier: './missing', reason: 'not-found' },
      { from: 'p/b.ts', specifier: '`./locales/${x}`', reason: 'dynamic-expression' },
    ];
    const report = runDoctor({ git: GIT_OK, head: head({ unresolved }), cache: { enabled: false } });
    expect(report.verdict).toBe('caution');
    const imports = report.checks.find((c) => c.id === 'imports')!;
    expect(imports.status).toBe('warning');
    expect(imports.summary).toBe("1 unresolved import, 1 dynamic import depwave can't follow");
    expect(imports.details).toHaveLength(2);
  });

  it('surfaces workspace warnings as caution', () => {
    const report = runDoctor({ git: GIT_OK, head: head({ workspace: workspace(['vitest'], ['two packages named "p"']) }), cache: { enabled: false } });
    expect(report.verdict).toBe('caution');
    expect(report.checks.find((c) => c.id === 'workspace')).toMatchObject({ status: 'warning', details: ['two packages named "p"'] });
  });

  it('is unsafe with no test files: nothing for a selective run to select', () => {
    const report = runDoctor({ git: GIT_OK, head: head({ graph: graph([], ['p/a.ts']) }), cache: { enabled: false } });
    expect(report.verdict).toBe('unsafe');
    expect(report.checks.find((c) => c.id === 'tests')).toMatchObject({ status: 'error' });
  });

  it('warns when a package with tests has no detected runner', () => {
    const report = runDoctor({ git: GIT_OK, head: head({ workspace: workspace([]) }), cache: { enabled: false } });
    expect(report.verdict).toBe('caution');
    expect(report.checks.find((c) => c.id === 'tests')).toMatchObject({ status: 'warning', details: ['p: test runner not detected (add vitest or jest to its dependencies)'] });
  });

  it('reports cache size when enabled, and a broken cache as caution rather than failing the run', () => {
    const ok = runDoctor({ git: GIT_OK, head: head(), cache: { enabled: true, stats: { path: '.depwave/cache.db', facts: 3, resolutions: 1, snapshots: 2, bytes: 2048 } } });
    expect(ok.checks.find((c) => c.id === 'cache')).toMatchObject({ status: 'ok', summary: '2.0 KB (3 facts, 1 resolutions, 2 snapshots)' });

    const broken = runDoctor({ git: GIT_OK, head: head(), cache: { enabled: true, error: 'EACCES: permission denied' } });
    expect(broken.verdict).toBe('caution');
    expect(broken.checks.find((c) => c.id === 'cache')).toMatchObject({ status: 'warning' });
  });
});
