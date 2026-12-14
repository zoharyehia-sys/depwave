import type { ShadowHistory } from '@depwave/core';
import { describe, expect, it } from 'vitest';
import { floorPercent, renderShadowHistoryMarkdown, renderShadowHistoryText } from './ShadowHistoryReporter.js';

const history = (overrides: Partial<ShadowHistory> = {}): ShadowHistory => ({
  verdict: 'gathering',
  target: 0.999,
  confidence: 0.95,
  runs: 38,
  since: null,
  excluded: { before: 0, undated: 0 },
  minWeeks: 0,
  span: null,
  versions: [{ version: '0.5.0', runs: 38, observedFailures: 412, missed: 0 }],
  duplicates: 0,
  selectionTested: 30,
  runAll: 8,
  incomplete: 0,
  observedFailures: 412,
  caught: 412,
  missed: 0,
  recall: 1,
  recallLowerBound: 0.99275,
  failuresNeeded: 2995,
  reduction: 0.74,
  timeReduction: null,
  timedRuns: 0,
  misses: [],
  ...overrides,
});

describe('shadow history reporters', () => {
  it('rounds percentages down, so a bound just under the target never prints as the target', () => {
    expect(floorPercent(0.99899)).toBe('99.8%');
    expect(floorPercent(0.999)).toBe('99.9%');
    expect(floorPercent(2 / 3)).toBe('66.6%');
    expect(floorPercent(1)).toBe('100%');
  });

  it('text: gathering says how many more failures it takes', () => {
    expect(renderShadowHistoryText(history())).toBe(
      [
        'depwave shadow history: no miss in 412 observed failures, not yet enough to show 99.9% recall ?',
        '  38 runs: 30 tested the selection, 8 selected everything',
        '  recall: 100% observed (412 of 412 caught); at least 99.2% at 95% confidence',
        '  a selective run would have skipped 74% of test files on average',
        '  Keep running every test: 2583 more observed failures with no miss would show 99.9% recall at 95% confidence (2995 in all).',
        '',
      ].join('\n'),
    );
  });

  it('text: no evidence prints no recall, and says what evidence takes', () => {
    const text = renderShadowHistoryText(history({ verdict: 'no-evidence', observedFailures: 0, caught: 0, recall: null, recallLowerBound: null, incomplete: 2 }));
    expect(text).toContain('nothing is known about recall yet ?');
    expect(text).not.toContain('recall:');
    expect(text).toContain('2 of the tested were incomplete');
    expect(text).toContain('a failure there may have gone unobserved');
    expect(text).toContain('takes 2995 observed failures with no miss');
  });

  it('text and markdown: misses with their category and advice for each category present', () => {
    const missed = history({
      verdict: 'missed',
      missed: 3,
      caught: 409,
      recall: 409 / 412,
      recallLowerBound: 0.98,
      misses: [
        { path: 'a.test.ts', count: 2, heads: ['0123456789abcdef0123456789abcdef01234567', 'feature'], category: 'unexplained' },
        { path: 'e2e/x.ts', count: 1, heads: ['h'], category: 'test-discovery' },
      ],
    });
    const text = renderShadowHistoryText(missed);
    expect(text).toMatch(/^depwave shadow history: 3 misses \(2 test files\) in 412 observed failures ✘\n/);
    expect(text).toContain('  missed: a.test.ts (2 runs, unexplained; at 0123456789ab, feature)\n');
    expect(text).toContain('  missed: e2e/x.ts (1 run, not recognized as a test file; at h)\n');
    expect(text).toContain('depwave why <test> --head <sha>');
    expect(text).toContain('can never be selected');
    expect(text).not.toContain('Flaky misses');

    const md = renderShadowHistoryMarkdown(missed);
    expect(md).toContain('#### 🕵️ Shadow history: 3 misses (2 test files) in 412 observed failures ❌');
    expect(md).toContain('| Observed failures | 412 (409 caught, 3 missed) |');
    expect(md).toContain('> - `a.test.ts`: 2 runs, unexplained; at 0123456789ab, feature');
  });

  it('test time saved: over every tested run, or says how many had durations', () => {
    const all = renderShadowHistoryText(history({ timeReduction: 0.8123, timedRuns: 30 }));
    expect(all).toContain('  a selective run would have skipped 74% of test files on average\n  and saved 81% of test time (over 30 runs)\n');
    expect(renderShadowHistoryText(history({ timeReduction: 0.5, timedRuns: 12 }))).toContain('and saved 50% of test time (over the 12 of 30 runs whose results had durations)');
    expect(renderShadowHistoryMarkdown(history({ timeReduction: 0.5, timedRuns: 30 }))).toContain('| Test time saved | 50% (over 30 runs) |');
    expect(all).not.toBe(renderShadowHistoryText(history()));
    expect(renderShadowHistoryText(history())).not.toContain('test time');
  });

  it('says what period and which versions the evidence covers, and what --since left out', () => {
    const text = renderShadowHistoryText(
      history({
        span: { from: '2026-11-02T10:00:00+02:00', to: '2026-12-14T08:00:00Z', weeks: 6.0, datedRuns: 28 },
        since: '2026-11-01',
        excluded: { before: 12, undated: 3 },
        versions: [
          { version: '0.6.0', runs: 20, observedFailures: 300, missed: 0 },
          { version: null, runs: 18, observedFailures: 0, missed: 0 },
        ],
      }),
    );
    expect(text).toContain('  evidence: commits from 2026-11-02 to 2026-12-14 (6 weeks; 28 of 30 tested runs have a date)\n');
    expect(text).toContain('  counting: only commits since 2026-11-01: left out 12 runs of earlier commits and 3 with no commit date\n');
    expect(text).toContain('  by depwave version: 0.6.0: 20 runs, 300 failures, none missed; unknown version: 18 runs\n');
    expect(renderShadowHistoryText(history({ span: { from: '2026-12-01', to: '2026-12-10', weeks: 9 / 7, datedRuns: 30 } }))).toContain('(9 days)');
    expect(renderShadowHistoryText(history())).not.toMatch(/evidence:|counting:|by depwave version:/);
    expect(renderShadowHistoryMarkdown(history({ since: '2026-11-01' }))).toContain('| Counting | only commits since 2026-11-01 |');
  });

  it('gathering for --min-weeks: says the failures are enough but the weeks are not', () => {
    const text = renderShadowHistoryText(
      history({ observedFailures: 3000, caught: 3000, recallLowerBound: 0.999001, minWeeks: 4, span: { from: '2026-12-01', to: '2026-12-15', weeks: 2, datedRuns: 30 } }),
    );
    expect(text).toMatch(/no miss in 3000 observed failures, over 2 weeks of the 4 weeks asked for \?/);
    expect(text).toContain('the failures show 99.9% recall at 95% confidence, but the evidence spans 2 weeks, and --min-weeks asks for 4 weeks.');
  });

  it('missed: points at --since for counting only what follows a fix', () => {
    expect(renderShadowHistoryText(history({ verdict: 'missed', missed: 1 }))).toContain('--since <date of the fix>');
  });

  it('ready: says the evidence backs selective runs', () => {
    const text = renderShadowHistoryText(history({ verdict: 'ready', observedFailures: 3000, caught: 3000, recallLowerBound: 0.999001 }));
    expect(text).toMatch(/recall is at least 99\.9% at 95% confidence ✔/);
    expect(text).toContain('Selective runs are backed by the evidence');
    expect(renderShadowHistoryMarkdown(history({ verdict: 'ready' }))).toContain('✅');
  });
});
