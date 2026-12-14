import type { MissCategory, ShadowHistory } from '@depwave/core';

const MAX_LISTED = 10;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const short = (rev: string) => (/^[0-9a-f]{40}$/.test(rev) ? rev.slice(0, 12) : rev);

/** Rounded down, so a bound just under the target never prints as the target: 0.99899 is "99.8%", not "99.9%". */
export const floorPercent = (x: number): string => `${Math.floor(x * 1000 + 1e-9) / 10}%`;

const CATEGORY: Record<MissCategory, string> = {
  'test-discovery': 'not recognized as a test file',
  flaky: 'flaky: passed in another run of the same commit',
  'unresolved-import': 'an import on its path did not resolve',
  'symbol-narrowing': 'depends on a changed file, not on what changed in it',
  unexplained: 'unexplained',
};

const ADVICE: Record<MissCategory, string> = {
  unexplained: 'Unexplained misses are a dependency no import shows (a file read at runtime, an environment variable) until shown otherwise: run `depwave why <test> --head <sha>`, and please report it.',
  'unresolved-import': 'Unresolved imports hide edges: fix the import or the resolver config (tsconfig paths, package exports), and please report it if the import is valid.',
  'symbol-narrowing': 'Symbol-narrowing misses depend on a changed file but not on what changed in it: flaky, or a link symbol analysis missed. `depwave why <test> --granularity file` shows the file path; please report the second kind (`--granularity file` would have selected them).',
  flaky: 'Flaky misses failed without the change: fix or quarantine those tests, or they will keep looking like misses.',
  'test-discovery': "Files depwave doesn't recognize as tests can never be selected: rename them to a test pattern, or keep them out of the runs you compare.",
};

/** The bound reached the target, but the evidence spans fewer weeks than `--min-weeks` asks. */
const waitingForWeeks = (h: ShadowHistory) => h.verdict === 'gathering' && h.recallLowerBound !== null && h.recallLowerBound >= h.target;

/** "9 days" under two weeks, else whole weeks, rounded down so it never claims more time than there was. */
function duration(weeks: number): string {
  const days = weeks * 7;
  return days < 14 ? plural(Math.floor(days + 1e-9), 'day') : plural(Math.floor(weeks + 1e-9), 'week');
}

/** "commits from 2026-11-02 to 2026-12-14 (6 weeks)" */
function spanDetail(h: ShadowHistory): string | undefined {
  const span = h.span;
  if (!span) return undefined;
  const dated = span.datedRuns < h.selectionTested ? `; ${span.datedRuns} of ${h.selectionTested} tested runs have a date` : '';
  return `commits from ${span.from.slice(0, 10)} to ${span.to.slice(0, 10)} (${duration(span.weeks)}${dated})`;
}

/** "since 2026-12-01: left out 12 runs of earlier commits and 3 with no commit date" */
function sinceDetail(h: ShadowHistory): string | undefined {
  if (h.since === null) return undefined;
  const left = [h.excluded.before > 0 ? `${plural(h.excluded.before, 'run')} of earlier commits` : '', h.excluded.undated > 0 ? `${h.excluded.undated} with no commit date` : ''].filter(Boolean);
  return `only commits since ${h.since}${left.length > 0 ? `: left out ${left.join(' and ')}` : ''}`;
}

/** "0.6.0: 12 runs, 30 failures, none missed; unknown version: 19 runs", only when there's more than one version. */
function versionsDetail(h: ShadowHistory): string | undefined {
  if (h.versions.length < 2) return undefined;
  return h.versions
    .map((v) => {
      const failures = v.observedFailures > 0 ? `, ${plural(v.observedFailures, 'failure')}, ${v.missed === 0 ? 'none' : v.missed} missed` : '';
      return `${v.version ?? 'unknown version'}: ${plural(v.runs, 'run')}${failures}`;
    })
    .join('; ');
}

function headline(h: ShadowHistory): string {
  const failures = plural(h.observedFailures, 'observed failure');
  switch (h.verdict) {
    case 'no-evidence':
      return 'no failure observed in a run that tested the selection, so nothing is known about recall yet';
    case 'missed':
      return `${h.missed} ${h.missed === 1 ? 'miss' : 'misses'} (${plural(h.misses.length, 'test file')}) in ${failures}`;
    case 'gathering':
      if (waitingForWeeks(h)) return `no miss in ${failures}, over ${h.span ? duration(h.span.weeks) : 'no dated commits'} of the ${plural(h.minWeeks, 'week')} asked for`;
      return `no miss in ${failures}, not yet enough to show ${floorPercent(h.target)} recall`;
    case 'ready':
      return `no miss in ${failures}: recall is at least ${floorPercent(h.target)} at ${floorPercent(h.confidence)} confidence`;
  }
}

/** "30 tested the selection, 8 selected everything; 2 of the tested were incomplete" */
function runsDetail(h: ShadowHistory): string {
  const parts = [`${h.selectionTested} tested the selection, ${h.runAll} selected everything`];
  if (h.incomplete > 0) parts.push(`${h.incomplete} of the tested ${h.incomplete === 1 ? 'was' : 'were'} incomplete`);
  if (h.duplicates > 0) parts.push(`${plural(h.duplicates, 'duplicate')} skipped`);
  return parts.join('; ');
}

function recallLine(h: ShadowHistory): string | undefined {
  if (h.recall === null || h.recallLowerBound === null) return undefined;
  return `recall: ${floorPercent(h.recall)} observed (${h.caught} of ${h.observedFailures} caught); at least ${floorPercent(h.recallLowerBound)} at ${floorPercent(h.confidence)} confidence`;
}

/** What it would take to switch to selective runs. */
function nextStep(h: ShadowHistory): string {
  const goal = `${floorPercent(h.target)} recall at ${floorPercent(h.confidence)} confidence`;
  switch (h.verdict) {
    case 'ready':
      return `Selective runs are backed by the evidence (${goal}). Keep the shadow check and a full run after merge.`;
    case 'missed':
      return 'Keep running every test: depwave missed failures. Resolve each miss, then count only the evidence that follows the fix with `--since <date of the fix>`.';
    case 'gathering': {
      if (waitingForWeeks(h)) {
        const span = h.span ? `spans ${duration(h.span.weeks)}` : 'has no commit dates (records from before depwave wrote them)';
        return `Keep running every test: the failures show ${goal}, but the evidence ${span}, and --min-weeks asks for ${plural(h.minWeeks, 'week')}.`;
      }
      const more = Math.max(0, h.failuresNeeded - h.observedFailures);
      return `Keep running every test: ${plural(more, 'more observed failure')} with no miss would show ${goal} (${h.failuresNeeded} in all).`;
    }
    case 'no-evidence':
      return `Keep running every test: showing ${goal} takes ${h.failuresNeeded} observed failures with no miss, from runs where depwave chose a subset.`;
  }
}

/** "2 runs, unexplained; at 0123456789ab, 89abcdef0123" */
function missDetail(miss: ShadowHistory['misses'][number]): string {
  const heads = miss.heads.slice(0, 3).map(short).join(', ') + (miss.heads.length > 3 ? ', …' : '');
  return `${plural(miss.count, 'run')}, ${CATEGORY[miss.category]}; at ${heads}`;
}

/**
 *   depwave shadow history: no miss in 412 observed failures, not yet enough to show 99.9% recall ?
 *     38 runs: 30 tested the selection, 8 selected everything
 *     recall: 100% observed (412 of 412 caught); at least 99.2% at 95% confidence
 *     a selective run would have skipped 74% of test files on average
 *     Keep running every test: 2583 more observed failures with no miss would show …
 */
export function renderShadowHistoryText(h: ShadowHistory): string {
  const mark = h.verdict === 'ready' ? '✔' : h.verdict === 'missed' ? '✘' : '?';
  const lines = [`depwave shadow history: ${headline(h)} ${mark}`, `  ${plural(h.runs, 'run')}: ${runsDetail(h)}`];
  for (const [label, detail] of [['evidence', spanDetail(h)], ['counting', sinceDetail(h)], ['by depwave version', versionsDetail(h)]] as const) {
    if (detail) lines.push(`  ${label}: ${detail}`);
  }
  const recall = recallLine(h);
  if (recall) lines.push(`  ${recall}`);
  if (h.reduction !== null) lines.push(`  a selective run would have skipped ${Math.round(h.reduction * 100)}% of test files on average`);
  if (h.timeReduction !== null) lines.push(`  and saved ${Math.round(h.timeReduction * 100)}% of test time (${timeBasis(h)})`);
  for (const miss of h.misses.slice(0, MAX_LISTED)) lines.push(`  missed: ${miss.path} (${missDetail(miss)})`);
  if (h.misses.length > MAX_LISTED) lines.push(`  … and ${h.misses.length - MAX_LISTED} more missed test files`);
  for (const category of categories(h)) lines.push(`  ${ADVICE[category]}`);
  if (h.incomplete > 0) lines.push(`  Incomplete runs had test files with no result (or come from an older depwave that didn't record it): a failure there may have gone unobserved, so it is in neither count.`);
  lines.push(`  ${nextStep(h)}`);
  return `${lines.join('\n')}\n`;
}

export function renderShadowHistoryMarkdown(h: ShadowHistory): string {
  const icon = h.verdict === 'ready' ? '✅' : h.verdict === 'missed' ? '❌' : '⏳';
  const lines = [`#### 🕵️ Shadow history: ${headline(h)} ${icon}`, '', '| | |', '|---|---|', `| Runs | ${h.runs}: ${runsDetail(h)} |`];
  for (const [label, detail] of [['Evidence', spanDetail(h)], ['Counting', sinceDetail(h)], ['By depwave version', versionsDetail(h)]] as const) {
    if (detail) lines.push(`| ${label} | ${detail} |`);
  }
  lines.push(`| Observed failures | ${h.observedFailures} (${h.caught} caught, ${h.missed} missed) |`);
  if (h.recall !== null && h.recallLowerBound !== null) {
    lines.push(`| Recall | ${floorPercent(h.recall)} observed, at least ${floorPercent(h.recallLowerBound)} at ${floorPercent(h.confidence)} confidence |`);
  }
  if (h.reduction !== null) lines.push(`| Average reduction | ${Math.round(h.reduction * 100)}% of test files skipped |`);
  if (h.timeReduction !== null) lines.push(`| Test time saved | ${Math.round(h.timeReduction * 100)}% (${timeBasis(h)}) |`);
  lines.push('');
  if (h.misses.length > 0) {
    lines.push('> [!CAUTION]', '> Failing test files depwave did not select:');
    for (const miss of h.misses.slice(0, MAX_LISTED)) lines.push(`> - \`${miss.path}\`: ${missDetail(miss)}`);
    if (h.misses.length > MAX_LISTED) lines.push(`> - … and ${h.misses.length - MAX_LISTED} more`);
    lines.push('>');
    for (const category of categories(h)) lines.push(`> ${ADVICE[category]}`);
    lines.push('');
  }
  lines.push(nextStep(h), '');
  return lines.join('\n');
}

/** "over 12 of 30 runs: the ones whose results had durations" */
function timeBasis(h: ShadowHistory): string {
  return h.timedRuns === h.selectionTested ? `over ${plural(h.timedRuns, 'run')}` : `over the ${h.timedRuns} of ${h.selectionTested} runs whose results had durations`;
}

function categories(h: ShadowHistory): MissCategory[] {
  return (['unexplained', 'symbol-narrowing', 'unresolved-import', 'flaky', 'test-discovery'] as const).filter((c) => h.misses.some((m) => m.category === c));
}
