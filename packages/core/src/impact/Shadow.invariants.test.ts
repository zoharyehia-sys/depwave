/**
 * Rules shadow mode must keep on any input, checked over generated runs. Example tests show it works on the cases
 * someone thought of; these show the accounting can't drift on the ones nobody did. Seeded: a failure reproduces.
 */
import { describe, expect, it } from 'vitest';
import type { TestPlan } from '../model/impact.js';
import type { ShadowResult, TestFileOutcome } from '../model/shadow.js';
import { compareShadow } from './Shadow.js';
import { aggregateShadow, clopperPearsonLower, type ShadowRecord } from './ShadowHistory.js';

/** mulberry32: small, fast, and the same sequence for the same seed on every platform. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
  const subset = <T>(items: readonly T[], p: number) => items.filter(() => next() < p);
  const shuffle = <T>(items: readonly T[]) => {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = int(i + 1);
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
    }
    return copy;
  };
  return { next, int, pick, subset, shuffle };
}

const CASES = 400;
const STATUSES: TestFileOutcome['status'][] = ['passed', 'failed', 'skipped'];

/** A plan, a run and the known test files, with overlaps and gaps on purpose: unknown files, repeats, missing results. */
function generate(seed: number) {
  const r = random(seed);
  const universe = Array.from({ length: 1 + r.int(12) }, (_, i) => `t${i}.test.ts`);
  const testFiles = new Set(r.subset(universe, 0.8));
  const runAll = r.next() < 0.15;
  const plan: TestPlan = { runAll, groups: [{ packageName: 'p', runner: 'vitest', tests: runAll ? [...testFiles] : r.subset([...testFiles], 0.4) }] };
  const outcomes: TestFileOutcome[] = [];
  for (const path of r.subset(universe, 0.85)) {
    for (let k = 1 + (r.next() < 0.2 ? r.int(3) : 0); k > 0; k--) {
      // Integer durations: sums don't depend on order.
      outcomes.push({ path, status: r.pick(STATUSES), ...(r.next() < 0.8 ? { durationMs: r.int(5000) } : {}) });
    }
  }
  return { r, plan, run: { outcomes, unattributedFailures: r.next() < 0.1 ? 1 + r.int(3) : 0 }, testFiles };
}

const isSorted = (xs: readonly string[]) => xs.every((x, i) => i === 0 || xs[i - 1]! < x);

describe('compareShadow invariants', () => {
  it(`holds on ${CASES} generated runs`, () => {
    for (let seed = 1; seed <= CASES; seed++) {
      const { r, plan, run, testFiles } = generate(seed);
      const result = compareShadow(plan, run, testFiles);
      const ctx = `seed ${seed}`;
      const selected = new Set(plan.groups.flatMap((g) => g.tests));
      const withResult = new Set(run.outcomes.map((o) => o.path));
      const failing = [...new Set(run.outcomes.filter((o) => o.status === 'failed').map((o) => o.path))].sort();

      // Every failure is accounted for exactly once: caught or missed, never both, never neither.
      expect(result.failed, ctx).toEqual(failing);
      expect([...result.caught, ...result.missed].sort(), ctx).toEqual(failing);
      expect(result.caught.filter((p) => result.missed.includes(p)), ctx).toEqual([]);
      if (plan.runAll) expect(result.missed, ctx).toEqual([]);
      else {
        expect(result.caught.every((p) => selected.has(p)), ctx).toBe(true);
        expect(result.missed.some((p) => selected.has(p)), ctx).toBe(false); // nothing selected is ever "missed"
      }

      // Every known test file either has a result or is listed as not run; results outside them are unrecognized.
      expect(result.notRun, ctx).toEqual([...testFiles].filter((p) => !withResult.has(p)).sort());
      expect(result.unrecognized, ctx).toEqual([...withResult].filter((p) => !testFiles.has(p)).sort());
      expect(result.ran, ctx).toBe(withResult.size);
      expect(result.totalTests, ctx).toBe(testFiles.size);
      for (const list of [result.failed, result.caught, result.missed, result.notRun, result.unrecognized]) expect(isSorted(list), ctx).toBe(true);

      // The verdict follows from the sets, and an incomplete run is never called sound unless everything was selected.
      const complete = result.notRun.length === 0 && run.unattributedFailures === 0;
      expect(result.basis, ctx).toEqual({ selectionTested: !plan.runAll, complete });
      expect(result.partial, ctx).toBe(result.notRun.length > 0);
      const verdict = result.missed.length > 0 ? 'missed' : !plan.runAll && !complete ? 'inconclusive' : 'sound';
      expect(result.verdict, ctx).toBe(verdict);

      // Test time: only known test files, the selected part never more than all of it, every timed file counted once.
      if (result.time) {
        expect(result.time.selectedMs, ctx).toBeLessThanOrEqual(result.time.totalMs);
        expect(result.time.files + result.time.unmeasured, ctx).toBe([...withResult].filter((p) => testFiles.has(p)).length);
      }

      // Order of results doesn't matter.
      expect(compareShadow(plan, { ...run, outcomes: r.shuffle(run.outcomes) }, testFiles), ctx).toEqual(result);
    }
  });
});

describe('aggregateShadow invariants', () => {
  it(`holds on ${CASES / 4} generated histories`, () => {
    for (let seed = 1; seed <= CASES / 4; seed++) {
      const r = random(seed * 7919);
      const records: ShadowRecord[] = [];
      for (let i = 0, n = r.int(15); i < n; i++) {
        const { plan, run, testFiles } = generate(seed * 1000 + i);
        const shadow: ShadowResult = compareShadow(plan, run, testFiles);
        const record = { source: `r${i}.json`, base: 'b', head: `h${r.int(4)}`, granularity: 'symbol', shadow };
        records.push(record);
        if (r.next() < 0.1) records.push({ ...record, source: `copy${i}.json` }); // a duplicate artifact
      }
      const history = aggregateShadow(records);
      const ctx = `seed ${seed}`;

      expect(history.runs + history.duplicates, ctx).toBe(records.length);
      expect(history.caught + history.missed, ctx).toBe(history.observedFailures);
      expect(history.misses.reduce((n, m) => n + m.count, 0), ctx).toBe(history.missed);
      expect(history.selectionTested + history.runAll, ctx).toBe(history.runs);
      expect(history.incomplete, ctx).toBeLessThanOrEqual(history.selectionTested);
      if (history.recall !== null) {
        expect(history.recallLowerBound!, ctx).toBeGreaterThanOrEqual(0);
        expect(history.recallLowerBound!, ctx).toBeLessThanOrEqual(history.recall + 1e-12);
      }
      if (history.timeReduction !== null) {
        expect(history.timeReduction, ctx).toBeGreaterThanOrEqual(0);
        expect(history.timeReduction, ctx).toBeLessThanOrEqual(1);
      }
      // `ready` only with no miss and a bound that reaches the target; any miss is `missed`.
      if (history.verdict === 'ready') expect(history.missed === 0 && history.recallLowerBound! >= history.target, ctx).toBe(true);
      expect(history.verdict === 'missed', ctx).toBe(history.missed > 0);

      // The order records arrive in doesn't change the totals.
      const shuffled = aggregateShadow(r.shuffle(records));
      const { misses: _a, ...totals } = history;
      const { misses: _b, ...shuffledTotals } = shuffled;
      expect(shuffledTotals, ctx).toEqual({ ...totals, timeReduction: shuffledTotals.timeReduction, reduction: shuffledTotals.reduction });
      if (history.timeReduction !== null) expect(shuffled.timeReduction, ctx).toBeCloseTo(history.timeReduction, 9);
      if (history.reduction !== null) expect(shuffled.reduction, ctx).toBeCloseTo(history.reduction, 9);
      expect(new Map(shuffled.misses.map((m) => [m.path, [m.count, m.category, [...m.heads].sort()]])), ctx).toEqual(
        new Map(history.misses.map((m) => [m.path, [m.count, m.category, [...m.heads].sort()]])),
      );
    }
  });

  it('the recall bound only rises with more caught failures, and never passes the observed recall', () => {
    for (const trials of [1, 2, 5, 30, 400, 3000]) {
      let previous = -1;
      for (let caught = 0; caught <= trials; caught += Math.max(1, Math.floor(trials / 25))) {
        const bound = clopperPearsonLower(caught, trials, 0.05);
        expect(bound, `${caught}/${trials}`).toBeGreaterThanOrEqual(previous);
        expect(bound, `${caught}/${trials}`).toBeLessThanOrEqual(caught / trials);
        previous = bound;
      }
    }
  });
});
