import { describe, expect, it } from 'vitest';
import type { ShadowResult } from '../model/shadow.js';
import { aggregateShadow, clopperPearsonLower, type ShadowRecord } from './ShadowHistory.js';

const result = (overrides: Partial<ShadowResult> = {}): ShadowResult => ({
  verdict: 'sound',
  runAll: false,
  basis: { selectionTested: true, complete: true },
  selected: 2,
  ran: 10,
  partial: false,
  totalTests: 10,
  notRun: [],
  failed: [],
  caught: [],
  missed: [],
  unrecognized: [],
  unattributedFailures: 0,
  ...overrides,
});

let n = 0;
const record = (shadow: ShadowResult, head = `h${++n}`): ShadowRecord => ({ source: `${head}.json`, base: 'b', head, granularity: 'symbol', shadow });
const caughtRun = (...paths: string[]) => record(result({ failed: paths, caught: paths }));

describe('clopperPearsonLower', () => {
  it('is alpha^(1/n) with no failure: about 3,000 observations to show 99.9% at 95%', () => {
    expect(clopperPearsonLower(3, 3, 0.05)).toBeCloseTo(0.3684, 4);
    expect(clopperPearsonLower(2995, 2995, 0.05)).toBeGreaterThanOrEqual(0.999);
    expect(clopperPearsonLower(2994, 2994, 0.05)).toBeLessThan(0.999);
  });

  it('matches the exact interval with a miss, and is 0 with no success', () => {
    // Reference: R binom.test(9, 10, alternative = "greater")$conf.int[1] = 0.6058367
    expect(clopperPearsonLower(9, 10, 0.05)).toBeCloseTo(0.6058, 4);
    expect(clopperPearsonLower(0, 10, 0.05)).toBe(0);
    expect(clopperPearsonLower(4990, 5000, 0.05)).toBeGreaterThan(0.996); // no underflow with thousands of trials
  });
});

describe('aggregateShadow', () => {
  it('has no evidence when nothing failed, however many runs', () => {
    const history = aggregateShadow([record(result()), record(result())]);
    expect(history).toMatchObject({ verdict: 'no-evidence', runs: 2, selectionTested: 2, observedFailures: 0, recall: null, recallLowerBound: null, reduction: 0.8 });
  });

  it('counts only runs that tested the selection: a run-all run would inflate recall', () => {
    const runAll = record(result({ runAll: true, basis: { selectionTested: false, complete: true }, selected: 10, failed: ['x.test.ts'], caught: ['x.test.ts'] }));
    const history = aggregateShadow([runAll, caughtRun('a.test.ts')]);
    expect(history).toMatchObject({ runs: 2, runAll: 1, selectionTested: 1, observedFailures: 1, caught: 1, recall: 1, verdict: 'gathering' });
    expect(history.failuresNeeded).toBe(2995);
  });

  it('is ready once enough failures were all caught', () => {
    const runs = Array.from({ length: 30 }, () => caughtRun(...Array.from({ length: 100 }, (_, i) => `t${i}.test.ts`)));
    expect(aggregateShadow(runs)).toMatchObject({ verdict: 'ready', observedFailures: 3000, recall: 1 });
    expect(aggregateShadow(runs.slice(0, 3), { target: 0.99 })).toMatchObject({ verdict: 'ready', failuresNeeded: 299 });
  });

  it('reports misses by file with a category: test discovery, flaky (passed in another run of the same head), or unexplained', () => {
    const history = aggregateShadow([
      record(result({ failed: ['a.test.ts', 'e2e/x.ts'], caught: ['a.test.ts'], missed: ['e2e/x.ts'], unrecognized: ['e2e/x.ts'] }), 'h-a'),
      record(result({ failed: ['flaky.test.ts'], missed: ['flaky.test.ts'] }), 'h-b'),
      record(result({ failed: [] }), 'h-b'), // the rerun: flaky.test.ts passed
      record(result({ failed: ['real.test.ts'], missed: ['real.test.ts'] }), 'h-c'),
      record(result({ failed: ['real.test.ts'], missed: ['real.test.ts'] }), 'h-d'),
    ]);
    expect(history).toMatchObject({ verdict: 'missed', observedFailures: 5, caught: 1, missed: 4, recall: 0.2 });
    expect(history.misses).toEqual([
      { path: 'real.test.ts', count: 2, heads: ['h-c', 'h-d'], category: 'unexplained' },
      { path: 'e2e/x.ts', count: 1, heads: ['h-a'], category: 'test-discovery' },
      { path: 'flaky.test.ts', count: 1, heads: ['h-b'], category: 'flaky' },
    ]);
  });

  it('categorizes from the miss diagnoses: unresolved import, symbol narrowing; flaky evidence wins', () => {
    const missedWith = (path: string, kind: 'narrowed' | 'unresolved' | 'no-path', head?: string) =>
      record(result({ failed: [path], missed: [path], diagnoses: [{ path, kind, reaches: 2, reachesChanged: [], unresolved: [] }] }), head);
    const history = aggregateShadow([
      missedWith('u.test.ts', 'unresolved'),
      missedWith('n.test.ts', 'narrowed'),
      missedWith('p.test.ts', 'no-path'),
      missedWith('f.test.ts', 'narrowed', 'same'),
      record(result(), 'same'), // f.test.ts passed on a rerun of the same commit
    ]);
    expect(Object.fromEntries(history.misses.map((m) => [m.path, m.category]))).toEqual({
      'u.test.ts': 'unresolved-import',
      'n.test.ts': 'symbol-narrowing',
      'p.test.ts': 'unexplained',
      'f.test.ts': 'flaky',
    });
  });

  it('a rerun where the file had no result is not evidence of flakiness', () => {
    const history = aggregateShadow([
      record(result({ failed: ['a.test.ts'], missed: ['a.test.ts'] }), 'h'),
      record(result({ notRun: ['a.test.ts'], partial: true, basis: { selectionTested: true, complete: false } }), 'h'),
    ]);
    expect(history.misses[0]).toMatchObject({ path: 'a.test.ts', category: 'unexplained' });
    expect(history.incomplete).toBe(1);
  });

  it('drops byte-identical duplicates (one artifact downloaded twice), keeps genuine reruns', () => {
    const a = caughtRun('a.test.ts');
    const history = aggregateShadow([a, { ...a, source: 'copy.json' }, record(result({ failed: ['a.test.ts'], caught: ['a.test.ts'], selected: 3 }), a.head)]);
    expect(history).toMatchObject({ runs: 2, duplicates: 1, observedFailures: 2 });
  });

  it('reads records from before `basis` existed', () => {
    const { basis: _, ...old } = result({ partial: true, notRun: ['b.test.ts'], failed: ['a.test.ts'], caught: ['a.test.ts'] });
    const history = aggregateShadow([record(old as ShadowResult)]);
    expect(history).toMatchObject({ selectionTested: 1, incomplete: 1, caught: 1 });
  });

  it('test time saved: all timed runs together (long runs weigh more), and only runs that tested the selection', () => {
    const timed = (totalMs: number, selectedMs: number) => record(result({ time: { totalMs, selectedMs, files: 10, unmeasured: 0 } }));
    const runAll = record(result({ runAll: true, basis: { selectionTested: false, complete: true }, time: { totalMs: 1e9, selectedMs: 1e9, files: 10, unmeasured: 0 } }));
    const history = aggregateShadow([timed(1000, 100), timed(9000, 4500), record(result()), runAll]);
    expect(history).toMatchObject({ timedRuns: 2, selectionTested: 3 });
    expect(history.timeReduction).toBeCloseTo(1 - 4600 / 10000);
    expect(aggregateShadow([record(result())])).toMatchObject({ timeReduction: null, timedRuns: 0 });
  });

  it('rejects a target or confidence outside (0, 1)', () => {
    expect(() => aggregateShadow([], { target: 1 })).toThrow(/target/);
    expect(() => aggregateShadow([], { confidence: 0 })).toThrow(/confidence/);
  });
});
