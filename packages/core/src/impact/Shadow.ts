import type { TestPlan } from '../model/impact.js';
import type { ShadowResult, ShadowRun, ShadowTime, TestFileOutcome } from '../model/shadow.js';

/**
 * Compares a selection with a full test run. `testFiles` is every file depwave classifies as a test at head: results
 * outside it are `unrecognized` (depwave could never select them), and test files without a result are `notRun`.
 * `sound` needs a result for every test file: a failure in one with no result would otherwise go unchecked.
 */
export function compareShadow(plan: TestPlan, run: ShadowRun, testFiles: ReadonlySet<string>): ShadowResult {
  const selected = new Set(plan.groups.flatMap((g) => g.tests));
  const byFile = mergeByFile(run.outcomes);

  const failed = [...byFile].filter(([, status]) => status === 'failed').map(([path]) => path).sort();
  const caught = plan.runAll ? failed : failed.filter((p) => selected.has(p));
  const missed = plan.runAll ? [] : failed.filter((p) => !selected.has(p));
  const unrecognized = [...byFile.keys()].filter((p) => !testFiles.has(p)).sort();
  const notRun = [...testFiles].filter((p) => !byFile.has(p)).sort();

  const complete = notRun.length === 0 && run.unattributedFailures === 0;
  const time = testTime(run.outcomes, testFiles, selected);
  let verdict: ShadowResult['verdict'] = 'sound';
  if (missed.length > 0) verdict = 'missed';
  else if (!plan.runAll && !complete) verdict = 'inconclusive';

  return {
    verdict,
    runAll: plan.runAll,
    basis: { selectionTested: !plan.runAll, complete },
    selected: selected.size,
    ran: byFile.size,
    partial: notRun.length > 0,
    totalTests: testFiles.size,
    notRun,
    failed,
    caught,
    missed,
    unrecognized,
    unattributedFailures: run.unattributedFailures,
    ...(time ? { time } : {}),
  };
}

/** Sums durations per known test file (repeats add up: retries and several runners all took time). */
function testTime(outcomes: readonly TestFileOutcome[], testFiles: ReadonlySet<string>, selected: ReadonlySet<string>): ShadowTime | undefined {
  const byFile = new Map<string, number | undefined>();
  for (const { path, durationMs } of outcomes) {
    if (!testFiles.has(path)) continue;
    const valid = durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : undefined;
    const previous = byFile.get(path);
    byFile.set(path, valid === undefined ? previous : (previous ?? 0) + valid);
  }
  let totalMs = 0;
  let selectedMs = 0;
  let files = 0;
  let unmeasured = 0;
  for (const [path, ms] of byFile) {
    if (ms === undefined) {
      unmeasured++;
      continue;
    }
    files++;
    totalMs += ms;
    if (selected.has(path)) selectedMs += ms;
  }
  return files === 0 ? undefined : { totalMs, selectedMs, files, unmeasured };
}

/** A file can appear several times (multiple result files, retries, JUnit suites): any failure wins. */
function mergeByFile(outcomes: readonly TestFileOutcome[]): Map<string, TestFileOutcome['status']> {
  const rank = { skipped: 0, passed: 1, failed: 2 } as const;
  const byFile = new Map<string, TestFileOutcome['status']>();
  for (const { path, status } of outcomes) {
    const previous = byFile.get(path);
    if (previous === undefined || rank[status] > rank[previous]) byFile.set(path, status);
  }
  return byFile;
}
