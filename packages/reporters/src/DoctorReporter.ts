import type { DoctorReport, DoctorStatus, DoctorVerdict } from '@depwave/core';

const MARK: Record<DoctorStatus, string> = { ok: '✔', warning: '?', error: '✘' };
const ICON: Record<DoctorStatus, string> = { ok: '✅', warning: '⚠️', error: '❌' };
const VERDICT_MARK: Record<DoctorVerdict, DoctorStatus> = { safe: 'ok', caution: 'warning', unsafe: 'error' };

const VERDICT_LINE: Record<DoctorVerdict, string> = {
  safe: 'safe for selective runs',
  caution: 'selective runs are possible, with the caveats below',
  unsafe: 'not safe for selective runs yet',
};

/**
 *   depwave doctor: safe for selective runs ✔
 *     git: merge-base of origin/main and HEAD is abcdef123456 ✔
 *     workspace: pnpm+turbo, 6 packages ✔
 *     imports: 2 unresolved imports ?
 *       src/a.ts → "./missing" (not-found)
 *     tests: 42 test files across 6 packages ✔
 *     cache: 1.2 MB (120 facts, 40 resolutions, 2 snapshots) ✔
 */
export function renderDoctorText(report: DoctorReport): string {
  const lines = [`depwave doctor: ${VERDICT_LINE[report.verdict]} ${MARK[VERDICT_MARK[report.verdict]]}`];
  for (const check of report.checks) {
    lines.push(`  ${check.id}: ${check.summary} ${MARK[check.status]}`);
    for (const detail of check.details) lines.push(`    ${detail}`);
  }
  return `${lines.join('\n')}\n`;
}

export function renderDoctorMarkdown(report: DoctorReport): string {
  const lines = [`#### 🩺 depwave doctor: ${VERDICT_LINE[report.verdict]} ${ICON[VERDICT_MARK[report.verdict]]}`, '', '| Check | | |', '|---|---|---|'];
  for (const check of report.checks) lines.push(`| ${check.id} | ${check.summary} | ${ICON[check.status]} |`);
  lines.push('');
  for (const check of report.checks) {
    if (check.details.length === 0) continue;
    lines.push(`<details><summary>${check.id}</summary>`, '');
    for (const detail of check.details) lines.push(`- ${detail}`);
    lines.push('', '</details>', '');
  }
  return lines.join('\n');
}
