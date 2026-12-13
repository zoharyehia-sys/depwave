import type { UnresolvedImport } from './impact.js';

/**
 * Where to look for the cause of a miss, from the head graph. In order of precedence:
 * unrecognized: depwave doesn't see the file as a test, so it could never be selected.
 * narrowed: the test depends on a changed file as a whole, but symbol-level analysis ruled it out: nothing it uses
 *   changed. Often right (a barrel re-exports the changed file): the failure is then flaky. Otherwise a missed link.
 * unresolved: an import on the way from the test could not be resolved: an edge depwave couldn't follow.
 * no-path: nothing the test imports changed, and every import resolved. A flaky test, or a dependency no import shows
 *   (a file read at runtime, an environment variable, a network call).
 */
export interface MissDiagnosis {
  path: string;
  kind: 'unrecognized' | 'narrowed' | 'unresolved' | 'no-path';
  /** Files the test depends on, itself included, through whole-file runtime dependencies. */
  reaches: number;
  /** Changed files among them, sorted. */
  reachesChanged: string[];
  /** Unresolved imports in those files. */
  unresolved: UnresolvedImport[];
}

/**
 * The shape of a `depwave shadow --format json` record, written as its `format`. Bump it when a field changes meaning
 * or a reader would need it to read the record right, so older readers refuse newer records instead of misreading
 * them. Records without `format` come from before it existed.
 */
export const SHADOW_RECORD_FORMAT = 1;

/** One test file's result from a real test run (Vitest/Jest JSON, JUnit XML), mapped to a repo-relative path. */
export interface TestFileOutcome {
  path: string;
  status: 'passed' | 'failed' | 'skipped';
  /** Time the runner spent on it, in milliseconds, when the results say. Repeats of a file add up. */
  durationMs?: number;
}

/**
 * Test time, from the durations in the results, over the test files depwave knows that have one. Summed per file, so
 * it's time spent testing, not wall-clock time: runners run files in parallel.
 */
export interface ShadowTime {
  /** All of it, in milliseconds. */
  totalMs: number;
  /** The part spent on test files depwave selected. */
  selectedMs: number;
  /** Test files with a duration. */
  files: number;
  /** Test files with a result but no duration: their time is in neither sum. */
  unmeasured: number;
}

export interface ShadowRun {
  outcomes: readonly TestFileOutcome[];
  /** Failures the results did not attribute to a file (e.g. JUnit without file paths). They can't be verified. */
  unattributedFailures: number;
}

/**
 * Shadow mode: CI still runs every test, and depwave checks its selection against what actually failed.
 * A failing test depwave did not select is a miss: a selective run would have shipped that regression.
 */
export interface ShadowResult {
  /**
   * An observation about this run, never a proof about the tests a selective run would skip.
   * sound: every test file depwave knows has a result, and every one that failed was selected (or none failed).
   * missed: a failing test file was not selected.
   * inconclusive: nothing was missed, but the check was incomplete: some test files have no result (`partial`), or
   * some failures could not be traced to a file. A failure there would have gone unchecked.
   */
  verdict: 'sound' | 'missed' | 'inconclusive';
  /** A global trigger selected everything, so nothing can be missed, and incomplete results don't matter. */
  runAll: boolean;
  /**
   * What the verdict rests on. These are separate claims, and aggregating runs needs both:
   * selectionTested: depwave chose a subset (not `runAll`), so its failures say something about the selection. A run
   *   where everything was selected can't miss anything, and its failures don't count as caught by the selection.
   * complete: every test file depwave knows has a result, and every failure was traced to a file. Everything being
   *   selected doesn't mean everything ran.
   */
  basis: { selectionTested: boolean; complete: boolean };
  /** Test files depwave selected. */
  selected: number;
  /** Files that appear in the results, test files or not. */
  ran: number;
  /** Some test files depwave knows at head have no result: `notRun` lists them. */
  partial: boolean;
  /** Every test file at head: the denominator for what a selective run would have saved. */
  totalTests: number;
  /** Test files at head with no result, sorted: tests that didn't run, or ran under a runner whose results weren't passed. */
  notRun: string[];
  /** Failing test files, sorted. */
  failed: string[];
  /** Failing test files depwave selected. */
  caught: string[];
  /** Failing test files depwave did NOT select. Each one is a soundness bug (or a flaky test). */
  missed: string[];
  /** Files in the results that depwave does not classify as test files: a test-discovery gap. */
  unrecognized: string[];
  unattributedFailures: number;
  /** One per missed file, in `missed` order: where to look for the cause. Absent when nothing was missed. */
  diagnoses?: MissDiagnosis[];
  /** Test time a selective run would have spent, against the full run. Absent when no result has a duration. */
  time?: ShadowTime;
}
