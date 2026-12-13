import type { MissDiagnosis, ShadowResult } from '@depwave/core';
import { listPaths } from './triggers.js';

export interface ShadowContext {
  base: string;
  head: string;
}

const MAX_LISTED = 10;
const short = (rev: string) => (/^[0-9a-f]{40}$/.test(rev) ? rev.slice(0, 12) : rev);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * "1m 5s", "12s", "0.4s", "2h 3m": test time at a glance. Rounded to what a person compares, never to zero when
 * there was some.
 */
export function formatDuration(ms: number): string {
  if (ms < 1000) return ms === 0 ? '0s' : `${Math.max(0.1, Math.round(ms / 100) / 10)}s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** ", and 12s of 4m 10s of test time (95% saved)": only when the results had durations. */
function timeSaved(result: ShadowResult): string {
  const time = result.time;
  if (!time || time.totalMs <= 0) return '';
  const saved = Math.max(0, Math.round((1 - time.selectedMs / time.totalMs) * 100));
  const untimed = time.unmeasured > 0 ? `; ${plural(time.unmeasured, 'file')} without a duration` : '';
  return `, and ${formatDuration(time.selectedMs)} of ${formatDuration(time.totalMs)} of test time (${saved}% saved${untimed})`;
}

/** What a selective run would have saved: "would have run 3 of 41 test files (93% skipped), and 12s of 4m 10s …". */
function savings(result: ShadowResult): string {
  if (result.runAll) return "a global trigger selected every test, so this run doesn't test depwave's selection";
  const total = result.totalTests;
  const skipped = total > 0 ? ` (${Math.max(0, Math.round((1 - result.selected / total) * 100))}% skipped)` : '';
  return `a selective run would have run ${result.selected} of ${plural(total, 'test file')}${skipped}${timeSaved(result)}`;
}

function headline(result: ShadowResult): string {
  switch (result.verdict) {
    case 'missed':
      return `${plural(result.missed.length, 'failing test file')} NOT selected`;
    case 'inconclusive':
      return result.partial
        ? `no miss seen, but ${result.notRun.length} of ${plural(result.totalTests, 'test file')} have no result`
        : `${plural(result.unattributedFailures, 'failure')} could not be traced to a test file`;
    case 'sound':
      if (result.runAll) return 'everything was selected, so nothing could be missed';
      return result.failed.length === 0 ? 'no failures, nothing to miss' : `all ${plural(result.failed.length, 'failing test file')} selected`;
  }
}

const MAX_UNRESOLVED = 2;

/** Where to look for the cause of one miss, in a sentence; undefined when there's nothing to add. */
export function describeMiss(d: MissDiagnosis): string | undefined {
  switch (d.kind) {
    case 'unrecognized':
      return undefined; // the missed line already says it
    case 'narrowed':
      return `it depends on changed ${listPaths(d.reachesChanged)} as a whole file, but not on what changed in ${d.reachesChanged.length === 1 ? 'it' : 'them'}, so symbol-level analysis ruled it out: if the failure comes from that change, symbol analysis missed a link (check \`depwave why <test> --granularity file\`, and please report it); otherwise the test is flaky`;
    case 'unresolved': {
      const shown = d.unresolved.slice(0, MAX_UNRESOLVED).map((u) => `${u.from} → '${u.specifier}' (${u.reason})`);
      const more = d.unresolved.length > MAX_UNRESOLVED ? ` and ${d.unresolved.length - MAX_UNRESOLVED} more` : '';
      return `${d.unresolved.length === 1 ? 'an import' : 'imports'} on its path didn't resolve, so depwave couldn't follow ${d.unresolved.length === 1 ? 'it' : 'them'}: ${shown.join(', ')}${more}`;
    }
    case 'no-path':
      return `none of the ${plural(d.reaches, 'file')} it depends on (itself included) changed: a flaky test, or a dependency no import shows (a file read at runtime, an environment variable, a network call)`;
  }
}

const diagnosisOf = (result: ShadowResult, path: string): string | undefined => {
  const d = result.diagnoses?.find((x) => x.path === path);
  return d && describeMiss(d);
};

const MISSED_HINT = 'Each one is either a flaky test or a dependency depwave did not see. Run `depwave why <test>` to check, and please report the second kind.';
const SELECTED_NOT_RAN = 'everything was selected, but these have no result';
const NOT_RUN_HINT =
  "A failure there would go unchecked. Pass their results too (--results), or keep tests your runners don't run out of the analysis (depwave.config.json `ignore`).";

/**
 *   depwave shadow 0123456789ab...HEAD: 1 failing test file NOT selected ✘
 *     a selective run would have run 3 of 41 test files (93% skipped)
 *     missed: packages/app/src/cart.test.ts
 */
export function renderShadowText(result: ShadowResult, ctx: ShadowContext): string {
  const mark = result.verdict === 'sound' ? '✔' : result.verdict === 'missed' ? '✘' : '?';
  const lines = [`depwave shadow ${short(ctx.base)}...${short(ctx.head)}: ${headline(result)} ${mark}`, `  ${savings(result)}`];
  // Under a global trigger the selection wasn't tested, so its failures were not "caught" by it.
  if (result.caught.length > 0) lines.push(`  ${result.basis.selectionTested ? 'caught' : 'failed'}: ${listPaths(result.caught, MAX_LISTED)}`);
  for (const path of result.missed) {
    lines.push(`  missed: ${path}${result.unrecognized.includes(path) ? ' (not recognized as a test file)' : ''}`);
    const why = diagnosisOf(result, path);
    if (why) lines.push(`    ${why}`);
  }
  if (result.missed.length > 0) lines.push(`  ${MISSED_HINT}`);
  if (result.partial && !result.runAll) lines.push(`  no result for: ${listPaths(result.notRun, MAX_LISTED)}`, `  ${NOT_RUN_HINT}`);
  if (result.partial && result.runAll) lines.push(`  ${SELECTED_NOT_RAN}: ${listPaths(result.notRun, MAX_LISTED)}`);
  // The inconclusive headline already says it when that's the only gap; otherwise (a miss, missing results) say it here.
  const headlineSaysIt = result.verdict === 'inconclusive' && !result.partial;
  if (result.unattributedFailures > 0 && !result.runAll && !headlineSaysIt) {
    lines.push(`  ${plural(result.unattributedFailures, 'failure')} could not be traced to a test file, so ${result.unattributedFailures === 1 ? 'it' : 'they'} could not be checked`);
  }
  if (result.unrecognized.length > 0) lines.push(`  ⚠ ${plural(result.unrecognized.length, 'result file')} depwave does not see as tests: ${listPaths(result.unrecognized)}`);
  return `${lines.join('\n')}\n`;
}

/** A section for the PR comment / job summary (appended under the impact report). */
export function renderShadowMarkdown(result: ShadowResult, ctx: ShadowContext): string {
  const icon = result.verdict === 'sound' ? '✅' : result.verdict === 'missed' ? '❌' : '⚠️';
  const lines = [`#### 🕵️ Shadow check: ${headline(result)} ${icon}`, '', `Compared against the test run of \`${short(ctx.head)}\`: ${savings(result)}.`, ''];
  if (result.missed.length > 0) {
    lines.push('> [!CAUTION]', '> These tests failed, but depwave did not select them:');
    for (const path of result.missed.slice(0, MAX_LISTED)) {
      const why = diagnosisOf(result, path);
      lines.push(`> - \`${path}\`${result.unrecognized.includes(path) ? ' (not recognized as a test file)' : ''}${why ? `: ${why}` : ''}`);
    }
    if (result.missed.length > MAX_LISTED) lines.push(`> - … and ${result.missed.length - MAX_LISTED} more`);
    lines.push('>', `> ${MISSED_HINT}`, '');
  }
  if (result.caught.length > 0) lines.push(`${result.basis.selectionTested ? 'Caught' : 'Failed'}: ${listPaths(result.caught, MAX_LISTED, (p) => `\`${p}\``)}.`, '');
  if (result.partial && !result.runAll) {
    lines.push(
      '> [!WARNING]',
      `> ${plural(result.notRun.length, 'test file')} depwave knows ${result.notRun.length === 1 ? 'has' : 'have'} no result, so this run can't confirm depwave would have caught a failure there: ${listPaths(result.notRun, 3, (p) => `\`${p}\``)}.`,
      `> ${NOT_RUN_HINT}`,
      '',
    );
  }
  if (result.partial && result.runAll) {
    lines.push('> [!NOTE]', `> Everything was selected, but these have no result: ${listPaths(result.notRun, 3, (p) => `\`${p}\``)}.`, '');
  }
  if (result.unattributedFailures > 0 && !result.runAll) {
    lines.push(
      '> [!WARNING]',
      '> Some failures name no file (JUnit without `file`/`classname` paths) or a file outside this repository (wrong `--results-root`?), so they could not be checked.',
      '',
    );
  }
  if (result.unrecognized.length > 0) {
    lines.push('> [!NOTE]', `> depwave does not classify ${listPaths(result.unrecognized, 3, (p) => `\`${p}\``)} as test files, so it can never select them.`, '');
  }
  return lines.join('\n');
}
