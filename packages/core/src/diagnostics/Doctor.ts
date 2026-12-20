import type { DependencyGraph } from '../graph/DependencyGraph.js';
import type { DoctorCheck, DoctorReport } from '../model/doctor.js';
import type { FileNode } from '../model/graph.js';
import type { UnresolvedImport } from '../model/impact.js';
import { runnerFor } from '../impact/TestSelector.js';
import type { TestPlanGroup } from '../model/impact.js';
import type { Workspace } from '../model/workspace.js';
import type { CacheStats } from '../ports/cache.js';

const MAX_LISTED = 10;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export type CacheCheckInput = { enabled: false } | { enabled: true; stats: CacheStats } | { enabled: true; error: string };
export type GitCheckInput = { ok: true; base: string; head: string; mergeBase: string } | { ok: false; error: string };

export interface DoctorInput {
  git: GitCheckInput;
  /** Present when `head` itself resolved, even if the merge-base above didn't (e.g. an unfetched base ref). */
  head?: { workspace: Workspace; graph: DependencyGraph; unresolved: readonly UnresolvedImport[] };
  cache: CacheCheckInput;
}

/**
 * Whether this repository is safe for selective runs right now (ARCHITECTURE.md Phase 6): git and the merge base,
 * workspace detection, unresolved/dynamic imports, the test runner and test files, and cache health. A pure
 * function over facts the CLI already gathers to run an analysis, so it's as cheap to test as any other model code.
 */
export function runDoctor(input: DoctorInput): DoctorReport {
  const checks: DoctorCheck[] = [gitCheck(input.git)];
  if (input.head) checks.push(workspaceCheck(input.head.workspace), importsCheck(input.head.unresolved), testsCheck(input.head.graph, input.head.workspace));
  checks.push(cacheCheck(input.cache));

  const hasError = checks.some((c) => c.status === 'error');
  const hasWarning = checks.some((c) => c.status === 'warning');
  return { verdict: hasError ? 'unsafe' : hasWarning ? 'caution' : 'safe', checks };
}

function gitCheck(git: GitCheckInput): DoctorCheck {
  if (!git.ok) return { id: 'git', status: 'error', summary: git.error, details: [] };
  return { id: 'git', status: 'ok', summary: `merge-base of ${git.base} and ${git.head} is ${short(git.mergeBase)}`, details: [] };
}

function workspaceCheck(workspace: Workspace): DoctorCheck {
  const warnings = workspace.warnings ?? [];
  const tool = workspace.tools.length > 0 ? workspace.tools.join('+') : 'none detected (single package)';
  return {
    id: 'workspace',
    status: warnings.length > 0 ? 'warning' : 'ok',
    summary: `${tool}, ${plural(workspace.packages.length, 'package')}`,
    details: warnings,
  };
}

function importsCheck(unresolved: readonly UnresolvedImport[]): DoctorCheck {
  if (unresolved.length === 0) return { id: 'imports', status: 'ok', summary: 'every import resolved', details: [] };
  const dynamic = unresolved.filter((u) => u.reason === 'dynamic-expression').length;
  const other = unresolved.length - dynamic;
  const parts = [other > 0 ? plural(other, 'unresolved import') : '', dynamic > 0 ? `${plural(dynamic, 'dynamic import')} depwave can't follow` : ''].filter(Boolean);
  return {
    id: 'imports',
    status: 'warning',
    summary: parts.join(', '),
    details: unresolved.slice(0, MAX_LISTED).map((u) => `${u.from} → "${u.specifier}" (${u.reason})`),
  };
}

function testsCheck(graph: DependencyGraph, workspace: Workspace): DoctorCheck {
  const files = [...graph.nodes('file')].filter((f) => f.isTest);
  if (files.length === 0) return { id: 'tests', status: 'error', summary: 'no test files found: nothing for a selective run to select', details: [] };

  const byName = new Map(workspace.packages.map((p) => [p.name, p]));
  const root = workspace.packages.find((p) => p.root === '');
  const packageOf = (file: FileNode): string | undefined => {
    const pkg = file.packageId === undefined ? undefined : graph.node(file.packageId);
    return pkg?.kind === 'package' ? pkg.name : undefined;
  };

  const runnerByPackage = new Map<string | undefined, TestPlanGroup['runner']>();
  for (const f of files) {
    const name = packageOf(f);
    if (!runnerByPackage.has(name)) runnerByPackage.set(name, runnerFor(name === undefined ? undefined : byName.get(name), root));
  }
  const unknown = [...runnerByPackage.entries()].filter(([, runner]) => runner === 'unknown');

  return {
    id: 'tests',
    status: unknown.length > 0 ? 'warning' : 'ok',
    summary: `${plural(files.length, 'test file')} across ${plural(runnerByPackage.size, 'package')}`,
    details: unknown.map(([name]) => `${name ?? '(no package)'}: test runner not detected (add vitest or jest to its dependencies)`),
  };
}

function cacheCheck(cache: CacheCheckInput): DoctorCheck {
  if (!cache.enabled) return { id: 'cache', status: 'ok', summary: 'disabled (--no-cache)', details: [] };
  if ('error' in cache) return { id: 'cache', status: 'warning', summary: `could not open: ${cache.error}`, details: [] };
  const { facts, resolutions, snapshots, bytes } = cache.stats;
  return { id: 'cache', status: 'ok', summary: `${formatBytes(bytes)} (${facts} facts, ${resolutions} resolutions, ${snapshots} snapshots)`, details: [] };
}

const short = (sha: string): string => (/^[0-9a-f]{40}$/.test(sha) ? sha.slice(0, 12) : sha);

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}
