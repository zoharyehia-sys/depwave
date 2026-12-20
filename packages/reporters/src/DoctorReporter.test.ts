import type { DoctorReport } from '@depwave/core';
import { describe, expect, it } from 'vitest';
import { renderDoctorMarkdown, renderDoctorText } from './DoctorReporter.js';

const safe: DoctorReport = {
  verdict: 'safe',
  checks: [
    { id: 'git', status: 'ok', summary: 'merge-base of origin/main and HEAD is abcdef123456', details: [] },
    { id: 'workspace', status: 'ok', summary: 'pnpm+turbo, 6 packages', details: [] },
    { id: 'imports', status: 'ok', summary: 'every import resolved', details: [] },
    { id: 'tests', status: 'ok', summary: '42 test files across 6 packages', details: [] },
    { id: 'cache', status: 'ok', summary: '1.2 MB (120 facts, 40 resolutions, 2 snapshots)', details: [] },
  ],
};

const caution: DoctorReport = {
  verdict: 'caution',
  checks: [
    { id: 'git', status: 'ok', summary: 'merge-base of origin/main and HEAD is abcdef123456', details: [] },
    { id: 'imports', status: 'warning', summary: '2 unresolved imports', details: ['src/a.ts → "./missing" (not-found)', 'src/b.ts → "./gone" (not-found)'] },
  ],
};

describe('doctor reporters', () => {
  it('text: one line per check with a mark, details indented further', () => {
    expect(renderDoctorText(safe)).toBe(
      [
        'depwave doctor: safe for selective runs ✔',
        '  git: merge-base of origin/main and HEAD is abcdef123456 ✔',
        '  workspace: pnpm+turbo, 6 packages ✔',
        '  imports: every import resolved ✔',
        '  tests: 42 test files across 6 packages ✔',
        '  cache: 1.2 MB (120 facts, 40 resolutions, 2 snapshots) ✔',
        '',
      ].join('\n'),
    );
    const text = renderDoctorText(caution);
    expect(text).toContain('depwave doctor: selective runs are possible, with the caveats below ?');
    expect(text).toContain('  imports: 2 unresolved imports ?');
    expect(text).toContain('    src/a.ts → "./missing" (not-found)');
  });

  it('markdown: a verdict heading, a table, and details folded into <details> per check', () => {
    const md = renderDoctorMarkdown(safe);
    expect(md).toContain('#### 🩺 depwave doctor: safe for selective runs ✅');
    expect(md).toContain('| tests | 42 test files across 6 packages | ✅ |');
    expect(md).not.toContain('<details>');

    const cautionMd = renderDoctorMarkdown(caution);
    expect(cautionMd).toContain('⚠️');
    expect(cautionMd).toContain('<details><summary>imports</summary>');
    expect(cautionMd).toContain('- src/a.ts → "./missing" (not-found)');
  });
});
