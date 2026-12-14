import type { ShadowResult } from '../model/shadow.js';

/** One `depwave shadow --format json` output, as CI uploads it. */
export interface ShadowRecord {
  /** Where it came from (a file path), for messages. */
  source: string;
  base: string;
  head: string;
  granularity?: string;
  /** The depwave version that wrote it, when the record says (format 1 and later). */
  depwave?: string;
  /** The head commit's committer date, ISO 8601, when the record says. */
  committedAt?: string;
  shadow: ShadowResult;
}

export interface ShadowHistoryOptions {
  /** Recall that enforced selection must be shown to reach. Default 0.999. */
  target?: number;
  /** Confidence for the recall lower bound. Default 0.95. */
  confidence?: number;
  /**
   * Count only runs of commits made at or after this time (ISO 8601): evidence from after a fix, or from the depwave
   * version in use. Runs with no commit date are left out too, since nothing shows they qualify.
   */
  since?: string;
  /** Weeks the counted evidence must span before `ready`, so a burst of failures in one week isn't enough. Default 0. */
  minWeeks?: number;
}

/** When the counted evidence was committed: the first and last dated selection-tested runs. */
export interface ShadowSpan {
  from: string;
  to: string;
  /** (to - from) in weeks, unrounded. */
  weeks: number;
  /** Selection-tested runs with a commit date: what the span rests on. */
  datedRuns: number;
}

/** The evidence one depwave version produced: a fix in a newer version doesn't change what an older one missed. */
export interface ShadowVersionEvidence {
  /** null: records from before depwave wrote its version. */
  version: string | null;
  runs: number;
  observedFailures: number;
  missed: number;
}

/**
 * Why a test was missed, as far as the records can tell, first match wins:
 * test-discovery: the failing file isn't a test file to depwave, so it could never be selected.
 * flaky: another run of the same head has a non-failing result for it, so the failure isn't tied to the change.
 * unresolved-import: its diagnosis found an import on its path that didn't resolve: an edge depwave couldn't follow.
 * symbol-narrowing: it depends on a changed file as a whole, but symbol-level analysis ruled it out: flaky, or a link
 *   symbol analysis missed.
 * unexplained: none of these. A dependency no import shows, until `depwave why` says otherwise.
 */
export type MissCategory = 'test-discovery' | 'flaky' | 'unresolved-import' | 'symbol-narrowing' | 'unexplained';

export interface ShadowMiss {
  path: string;
  /** Runs it was missed in. */
  count: number;
  /** Heads it was missed at, in input order, unique. */
  heads: string[];
  category: MissCategory;
}

/**
 * What many shadow runs add up to.
 * no-evidence: no run that tested the selection observed a failure, so nothing is known about recall.
 * missed: at least one failing test file was not selected.
 * gathering: no miss, but too few failures were observed to show `target` recall at `confidence`, or the evidence
 *   spans fewer than `minWeeks` weeks.
 * ready: no miss, and enough failures to show recall of at least `target` at `confidence`.
 */
export type ShadowHistoryVerdict = 'no-evidence' | 'missed' | 'gathering' | 'ready';

export interface ShadowHistory {
  verdict: ShadowHistoryVerdict;
  target: number;
  confidence: number;
  /** Records counted, after duplicates and `since`. */
  runs: number;
  /** The `since` given, or null. */
  since: string | null;
  /** Left out by `since`: runs of earlier commits, and runs with no commit date. */
  excluded: { before: number; undated: number };
  minWeeks: number;
  /** When the counted, selection-tested evidence was committed; null when none of it has a date. */
  span: ShadowSpan | null;
  /** By depwave version, newest first; versionless records last. */
  versions: ShadowVersionEvidence[];
  /** Byte-for-byte repeats of another record (the same artifact downloaded twice): not counted. */
  duplicates: number;
  /** Runs where depwave chose a subset: the only ones that say anything about the selection. */
  selectionTested: number;
  /** Runs where a global trigger selected everything. */
  runAll: number;
  /** Selection-tested runs that were incomplete: a failure in a file without a result went unobserved. */
  incomplete: number;
  /** Failing test files across selection-tested runs, one per file per run. */
  observedFailures: number;
  caught: number;
  missed: number;
  /** caught ÷ observedFailures; null with no observed failure. */
  recall: number | null;
  /** One-sided Clopper-Pearson lower bound on recall at `confidence`; null with no observed failure. */
  recallLowerBound: number | null;
  /** Observed failures, all caught, needed to show `target` at `confidence`. */
  failuresNeeded: number;
  /** Mean share of test files a selective run would have skipped, over selection-tested runs; null with none. */
  reduction: number | null;
  /**
   * Share of test time a selective run would have saved, over the selection-tested runs whose results had durations:
   * all their time together, so long runs weigh more. Null with no such run.
   */
  timeReduction: number | null;
  /** Selection-tested runs with durations: what `timeReduction` rests on. */
  timedRuns: number;
  /** By path; most-missed first. */
  misses: ShadowMiss[];
}

/**
 * Aggregates shadow records. Only runs with `basis.selectionTested` count toward recall: a run where everything was
 * selected can't miss anything, so counting it would inflate recall.
 */
export function aggregateShadow(records: readonly ShadowRecord[], options: ShadowHistoryOptions = {}): ShadowHistory {
  const target = options.target ?? 0.999;
  const confidence = options.confidence ?? 0.95;
  const minWeeks = options.minWeeks ?? 0;
  if (!(target > 0 && target < 1)) throw new Error(`target must be between 0 and 1 (exclusive), got ${target}`);
  if (!(confidence > 0 && confidence < 1)) throw new Error(`confidence must be between 0 and 1 (exclusive), got ${confidence}`);
  if (!(minWeeks >= 0 && Number.isFinite(minWeeks))) throw new Error(`minWeeks must be 0 or more, got ${minWeeks}`);
  const since = options.since ?? null;
  const sinceMs = since === null ? null : Date.parse(since);
  if (sinceMs !== null && Number.isNaN(sinceMs)) throw new Error(`since must be a date (ISO 8601, like 2026-12-01), got ${since}`);

  const seen = new Set<string>();
  const unique: ShadowRecord[] = [];
  const excluded = { before: 0, undated: 0 };
  let duplicates = 0;
  for (const record of records) {
    const key = JSON.stringify([record.base, record.head, record.granularity, record.shadow]);
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    if (sinceMs !== null) {
      const at = committedMs(record);
      if (at === null) {
        excluded.undated++;
        continue;
      }
      if (at < sinceMs) {
        excluded.before++;
        continue;
      }
    }
    unique.push(record);
  }

  let selectionTested = 0;
  let runAll = 0;
  let incomplete = 0;
  let caught = 0;
  let missed = 0;
  const reductions: number[] = [];
  let timedRuns = 0;
  let totalMs = 0;
  let selectedMs = 0;
  const misses = new Map<string, { count: number; heads: string[]; discovery: boolean; flaky: boolean; unresolved: boolean; narrowed: boolean }>();
  const versions = new Map<string | null, ShadowVersionEvidence>();
  let first: { ms: number; at: string } | null = null;
  let last: { ms: number; at: string } | null = null;
  let datedRuns = 0;

  for (const record of unique) {
    const { shadow } = record;
    const basis = basisOf(shadow);
    const version = record.depwave ?? null;
    const byVersion = versions.get(version) ?? { version, runs: 0, observedFailures: 0, missed: 0 };
    byVersion.runs++;
    versions.set(version, byVersion);
    if (shadow.runAll) runAll++;
    if (!basis.selectionTested) continue;
    selectionTested++;
    byVersion.observedFailures += shadow.caught.length + shadow.missed.length;
    byVersion.missed += shadow.missed.length;
    const at = committedMs(record);
    if (at !== null) {
      datedRuns++;
      // Ties keep the earlier-sorting string, so the input order never changes the result.
      if (first === null || at < first.ms || (at === first.ms && record.committedAt! < first.at)) first = { ms: at, at: record.committedAt! };
      if (last === null || at > last.ms || (at === last.ms && record.committedAt! > last.at)) last = { ms: at, at: record.committedAt! };
    }
    if (!basis.complete) incomplete++;
    caught += shadow.caught.length;
    missed += shadow.missed.length;
    if (shadow.totalTests > 0) reductions.push(Math.max(0, 1 - shadow.selected / shadow.totalTests));
    if (shadow.time && shadow.time.totalMs > 0) {
      timedRuns++;
      totalMs += shadow.time.totalMs;
      selectedMs += Math.min(shadow.time.selectedMs, shadow.time.totalMs);
    }

    for (const path of shadow.missed) {
      const entry = misses.get(path) ?? { count: 0, heads: [], discovery: false, flaky: false, unresolved: false, narrowed: false };
      entry.count++;
      if (!entry.heads.includes(record.head)) entry.heads.push(record.head);
      const diagnosis = shadow.diagnoses?.find((d) => d.path === path);
      if (shadow.unrecognized.includes(path) || diagnosis?.kind === 'unrecognized') entry.discovery = true;
      if (diagnosis?.kind === 'unresolved') entry.unresolved = true;
      if (diagnosis?.kind === 'narrowed') entry.narrowed = true;
      if (unique.some((other) => other.head === record.head && hadNonFailingResult(other.shadow, path))) entry.flaky = true;
      misses.set(path, entry);
    }
  }

  const observedFailures = caught + missed;
  const recall = observedFailures === 0 ? null : caught / observedFailures;
  const recallLowerBound = observedFailures === 0 ? null : clopperPearsonLower(caught, observedFailures, 1 - confidence);
  const failuresNeeded = Math.ceil(Math.log(1 - confidence) / Math.log(target));

  const span = first && last ? { from: first.at, to: last.at, weeks: (last.ms - first.ms) / WEEK_MS, datedRuns } : null;

  let verdict: ShadowHistoryVerdict;
  if (missed > 0) verdict = 'missed';
  else if (observedFailures === 0) verdict = 'no-evidence';
  else verdict = recallLowerBound! >= target && (span?.weeks ?? 0) >= minWeeks ? 'ready' : 'gathering';

  return {
    verdict,
    target,
    confidence,
    runs: unique.length,
    since,
    excluded,
    minWeeks,
    span,
    versions: [...versions.values()].sort((a, b) => compareVersions(b.version, a.version)),
    duplicates,
    selectionTested,
    runAll,
    incomplete,
    observedFailures,
    caught,
    missed,
    recall,
    recallLowerBound,
    failuresNeeded,
    reduction: reductions.length === 0 ? null : reductions.reduce((a, b) => a + b, 0) / reductions.length,
    timeReduction: timedRuns === 0 ? null : 1 - selectedMs / totalMs,
    timedRuns,
    misses: [...misses]
      .map(([path, m]) => ({ path, count: m.count, heads: m.heads, category: categoryOf(m) }))
      .sort((a, b) => b.count - a.count || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  };
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function committedMs(record: ShadowRecord): number | null {
  if (record.committedAt === undefined) return null;
  const ms = Date.parse(record.committedAt);
  return Number.isNaN(ms) ? null : ms;
}

/** Semver-ish order: numeric parts compared as numbers, a pre-release before its release, null (no version) lowest. */
export function compareVersions(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  const [coreA = '', preA] = a.split('-', 2);
  const [coreB = '', preB] = b.split('-', 2);
  const partsA = coreA.split('.');
  const partsB = coreB.split('.');
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
    const x = Number(partsA[i] ?? 0);
    const y = Number(partsB[i] ?? 0);
    if (Number.isNaN(x) || Number.isNaN(y)) return a < b ? -1 : 1;
    if (x !== y) return x - y;
  }
  if (preA === undefined && preB !== undefined) return 1;
  if (preA !== undefined && preB === undefined) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function categoryOf(m: { discovery: boolean; flaky: boolean; unresolved: boolean; narrowed: boolean }): MissCategory {
  if (m.discovery) return 'test-discovery';
  if (m.flaky) return 'flaky';
  if (m.unresolved) return 'unresolved-import';
  if (m.narrowed) return 'symbol-narrowing';
  return 'unexplained';
}

/** Records from before `basis` existed: derive it the way `compareShadow` does. */
function basisOf(shadow: ShadowResult): ShadowResult['basis'] {
  return shadow.basis ?? { selectionTested: !shadow.runAll, complete: !shadow.partial && shadow.unattributedFailures === 0 };
}

/** The run saw this test file and it didn't fail: it's a known test (not unrecognized) with a result, not in `failed`. */
function hadNonFailingResult(shadow: ShadowResult, path: string): boolean {
  return shadow.totalTests > 0 && !shadow.failed.includes(path) && !shadow.notRun.includes(path) && !shadow.unrecognized.includes(path);
}

/**
 * The exact one-sided lower confidence bound for a binomial proportion: the p where seeing `successes` or more out of
 * `trials` has probability `alpha`. With no failure that's alpha^(1/n), the "rule of three" for small alpha.
 */
export function clopperPearsonLower(successes: number, trials: number, alpha: number): number {
  if (successes <= 0) return 0;
  if (successes >= trials) return Math.pow(alpha, 1 / trials);
  let lo = 0;
  let hi = successes / trials;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (upperTail(successes, trials, mid) < alpha) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** P(X >= k) for X ~ Binomial(n, p), summed in log space so thousands of trials don't underflow. */
function upperTail(k: number, n: number, p: number): number {
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  const logP = Math.log(p);
  const logQ = Math.log1p(-p);
  let logChoose = logBinomial(n, k);
  let total = 0;
  for (let i = k; i <= n; i++) {
    total += Math.exp(logChoose + i * logP + (n - i) * logQ);
    logChoose += Math.log(n - i) - Math.log(i + 1);
  }
  return Math.min(1, total);
}

function logBinomial(n: number, k: number): number {
  let sum = 0;
  for (let i = 1; i <= k; i++) sum += Math.log(n - k + i) - Math.log(i);
  return sum;
}
