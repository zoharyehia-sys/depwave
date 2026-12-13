import type { ShadowResult } from '@depwave/core';
import { describe, expect, it } from 'vitest';
import { describeMiss, formatDuration, renderShadowMarkdown, renderShadowText } from './ShadowReporter.js';

const ctx = { base: '0123456789abcdef0123456789abcdef01234567', head: 'HEAD' };
const result = (overrides: Partial<ShadowResult>): ShadowResult => ({
  verdict: 'sound',
  runAll: false,
  basis: { selectionTested: true, complete: true },
  selected: 3,
  ran: 40,
  partial: false,
  totalTests: 40,
  notRun: [],
  failed: [],
  caught: [],
  missed: [],
  unrecognized: [],
  unattributedFailures: 0,
  ...overrides,
});

describe('shadow reporters', () => {
  it('text: headline with the savings, and every miss on its own line', () => {
    const text = renderShadowText(result({ verdict: 'missed', failed: ['a.test.ts', 'e2e/b.ts'], missed: ['a.test.ts', 'e2e/b.ts'], unrecognized: ['e2e/b.ts'] }), ctx);
    expect(text).toBe(
      [
        'depwave shadow 0123456789ab...HEAD: 2 failing test files NOT selected ✘',
        '  a selective run would have run 3 of 40 test files (93% skipped)',
        '  missed: a.test.ts',
        '  missed: e2e/b.ts (not recognized as a test file)',
        '  Each one is either a flaky test or a dependency depwave did not see. Run `depwave why <test>` to check, and please report the second kind.',
        '  ⚠ 1 result file depwave does not see as tests: e2e/b.ts',
        '',
      ].join('\n'),
    );
  });

  it('incomplete results: inconclusive, naming the test files without a result, never "3 of 1"', () => {
    const partial = result({ verdict: 'inconclusive', selected: 3, ran: 1, partial: true, totalTests: 6, notRun: ['b.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts', 'f.test.ts'] });
    const text = renderShadowText(partial, ctx);
    expect(text).toContain('depwave shadow 0123456789ab...HEAD: no miss seen, but 5 of 6 test files have no result ?\n');
    expect(text).toContain('\n  a selective run would have run 3 of 6 test files (50% skipped)\n');
    expect(text).toContain('\n  no result for: b.test.ts, c.test.ts, d.test.ts, e.test.ts and f.test.ts\n');
    expect(text).not.toContain('of 1 test file');
    const md = renderShadowMarkdown(partial, ctx);
    expect(md).toContain('#### 🕵️ Shadow check: no miss seen, but 5 of 6 test files have no result ⚠️');
    expect(md).toContain("> 5 test files depwave knows have no result, so this run can't confirm depwave would have caught a failure there");
  });

  it('formats durations for comparing at a glance, never rounding some time down to zero', () => {
    expect([0, 1, 49, 420, 999, 1000, 12_400, 59_600, 65_000, 3_599_000, 7_380_000].map(formatDuration)).toEqual([
      '0s', '0.1s', '0.1s', '0.4s', '1s', '1s', '12s', '1m 0s', '1m 5s', '59m 59s', '2h 3m',
    ]);
  });

  it('adds the test time a selective run would have spent, when the results had durations', () => {
    const timed = renderShadowText(result({ time: { totalMs: 250_000, selectedMs: 12_000, files: 40, unmeasured: 0 } }), ctx);
    expect(timed).toContain('  a selective run would have run 3 of 40 test files (93% skipped), and 12s of 4m 10s of test time (95% saved)\n');
    const partly = renderShadowText(result({ time: { totalMs: 1000, selectedMs: 500, files: 39, unmeasured: 1 } }), ctx);
    expect(partly).toContain('and 0.5s of 1s of test time (50% saved; 1 file without a duration)');
    expect(renderShadowMarkdown(result({ time: { totalMs: 60_000, selectedMs: 6_000, files: 40, unmeasured: 0 } }), ctx)).toContain('and 6s of 1m 0s of test time (90% saved)');
  });

  it('describes each kind of miss diagnosis, capping the unresolved imports listed', () => {
    const base = { path: 't.test.ts', reaches: 4, reachesChanged: [] as string[], unresolved: [] as Array<{ from: string; specifier: string; reason: string }> };
    expect(describeMiss({ ...base, kind: 'unrecognized' })).toBeUndefined();
    expect(describeMiss({ ...base, kind: 'narrowed', reachesChanged: ['a.ts', 'b.ts'] })).toMatch(/^it depends on changed a\.ts and b\.ts as a whole file, but not on what changed in them, .*--granularity file.*otherwise the test is flaky$/);
    const open = (n: number) => ({ from: `l${n}.ts`, specifier: `./x${n}`, reason: 'not-found' });
    expect(describeMiss({ ...base, kind: 'unresolved', unresolved: [open(1), open(2), open(3)] })).toBe(
      "imports on its path didn't resolve, so depwave couldn't follow them: l1.ts → './x1' (not-found), l2.ts → './x2' (not-found) and 1 more",
    );
    expect(describeMiss({ ...base, kind: 'no-path' })).toMatch(/^none of the 4 files it depends on \(itself included\) changed: a flaky test/);
  });

  it('markdown: each miss carries its diagnosis', () => {
    const md = renderShadowMarkdown(
      result({ verdict: 'missed', failed: ['a.test.ts'], missed: ['a.test.ts'], diagnoses: [{ path: 'a.test.ts', kind: 'no-path', reaches: 2, reachesChanged: [], unresolved: [] }] }),
      ctx,
    );
    expect(md).toContain('> - `a.test.ts`: none of the 2 files it depends on (itself included) changed');
  });

  it('text: unattributed failures are mentioned next to a miss, not only in an inconclusive headline', () => {
    const text = renderShadowText(result({ verdict: 'missed', failed: ['a.test.ts'], missed: ['a.test.ts'], unattributedFailures: 2 }), ctx);
    expect(text).toContain('  2 failures could not be traced to a test file, so they could not be checked\n');
    const headlineOnly = renderShadowText(result({ verdict: 'inconclusive', unattributedFailures: 1 }), ctx);
    expect(headlineOnly.match(/could not be traced/g)).toHaveLength(1);
  });

  it('markdown: unattributed failures and run-all are explained, not shown as a pass', () => {
    const inconclusive = renderShadowMarkdown(result({ verdict: 'inconclusive', unattributedFailures: 2 }), ctx);
    expect(inconclusive).toContain('#### 🕵️ Shadow check: 2 failures could not be traced to a test file ⚠️');
    expect(inconclusive).toContain('> [!WARNING]');

  });

  it('run-all: says the selection was not tested, and that selected is not the same as ran', () => {
    const runAll = result({ runAll: true, basis: { selectionTested: false, complete: false }, failed: ['a.test.ts'], caught: ['a.test.ts'], partial: true, notRun: ['z.test.ts'] });
    const md = renderShadowMarkdown(runAll, ctx);
    expect(md).toContain('#### 🕵️ Shadow check: everything was selected, so nothing could be missed ✅');
    expect(md).toContain("a global trigger selected every test, so this run doesn't test depwave's selection.");
    expect(md).toContain('Failed: `a.test.ts`.');
    expect(md).not.toContain('Caught');
    // Nothing can be missed, so no warning, but the gap is still on record.
    expect(md).not.toContain('[!WARNING]');
    expect(md).toContain('> [!NOTE]\n> Everything was selected, but these have no result: `z.test.ts`.');

    const text = renderShadowText(runAll, ctx);
    expect(text).toContain('everything was selected, so nothing could be missed ✔\n');
    expect(text).toContain('\n  failed: a.test.ts\n');
    expect(text).toContain('\n  everything was selected, but these have no result: z.test.ts\n');
  });

  it('markdown: no failures is still worth a line (the track record), with the savings', () => {
    expect(renderShadowMarkdown(result({}), ctx)).toContain('no failures, nothing to miss ✅\n\nCompared against the test run of `HEAD`: a selective run would have run 3 of 40 test files (93% skipped).');
  });
});
