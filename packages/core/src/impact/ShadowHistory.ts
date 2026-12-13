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
  shadow: ShadowResult;
}

export interface ShadowHistoryOptions {
  /** Recall that enforced selection must be shown to reach. Default 0.999. */
  target?: number;
  /** Confidence for the recall lower bound. Default 0.95. */
  confidence?: number;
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
 * gathering: no miss, but too few failures were observed to show `target` recall at `confidence`.
 * ready: no miss, and enough failures to show recall of at least `target` at `confidence`.
 */
export type ShadowHistoryVerdict = 'no-evidence' | 'missed' | 'gathering' | 'ready';

export interface ShadowHistory {
  verdict: ShadowHistoryVerdict;
  target: number;
  confidence: number;
  /** Records counted, after duplicates. */
  runs: number;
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
  if (!(target > 0 && target < 1)) throw new Error(`target must be between 0 and 1 (exclusive), got ${target}`);
  if (!(confidence > 0 && confidence < 1)) throw new Error(`confidence must be between 0 and 1 (exclusive), got ${confidence}`);

  const seen = new Set<string>();
  const unique: ShadowRecord[] = [];
  for (const record of records) {
    const key = JSON.stringify([record.base, record.head, record.granularity, record.shadow]);
    if (seen.has(key)) continue;
    seen.add(key);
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

  for (const record of unique) {
    const { shadow } = record;
    const basis = basisOf(shadow);
    if (shadow.runAll) runAll++;
    if (!basis.selectionTested) continue;
    selectionTested++;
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

  let verdict: ShadowHistoryVerdict;
  if (missed > 0) verdict = 'missed';
  else if (observedFailures === 0) verdict = 'no-evidence';
  else verdict = recallLowerBound! >= target ? 'ready' : 'gathering';

  return {
    verdict,
    target,
    confidence,
    runs: unique.length,
    duplicates: records.length - unique.length,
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
