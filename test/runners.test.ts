/**
 * Shadow mode reads what test runners write, so their real output is the contract, not hand-written samples of it.
 * This runs the Vitest this repository installs on a scratch project and parses its JSON and JUnit reports: a format
 * change in a Vitest upgrade fails here, before shadow mode misreads a real run.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseTestResults, toShadowRun } from '../packages/cli/src/shadow/testResults.js';

const VITEST = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');

const FILES: Record<string, string> = {
  'ok.test.js': "it('ok', () => expect(1).toBe(1));\nit.skip('later', () => {});\n",
  'bad.test.js': "it('bad', () => expect(1).toBe(2));\nit('fine', () => {});\n",
  'broken.test.js': "throw new Error('cannot load');\n", // fails before any test is collected
  'skip.test.js': "it.skip('a', () => {});\n",
};

/** Runs Vitest in a child process; it exits 1 because tests fail, which is the point. */
function runVitest(root: string, reporter: string, outputFile: string): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('VITEST'))); // not "inside a test run"
  try {
    execFileSync(process.execPath, [VITEST, 'run', '--root', root, '--globals', `--reporter=${reporter}`, `--outputFile=${outputFile}`], { env, stdio: 'ignore' });
  } catch {
    // expected: failing tests
  }
  return readFileSync(outputFile, 'utf8');
}

describe('real Vitest output', () => {
  let root: string;
  let json: string;
  let junit: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'depwave-runner-'));
    writeFileSync(join(root, 'package.json'), '{ "name": "runner-fixture", "type": "module" }\n');
    for (const [name, content] of Object.entries(FILES)) writeFileSync(join(root, name), content);
    json = runVitest(root, 'json', join(root, 'results.json'));
    junit = runVitest(root, 'junit', join(root, 'results.xml'));
  }, 120_000);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const byFile = (content: string) => {
    const run = toShadowRun([parseTestResults(content)], root, root);
    const merged = new Map<string, { status: string; timed: boolean }>();
    const rank: Record<string, number> = { skipped: 0, passed: 1, failed: 2 };
    for (const o of run.outcomes) {
      const prev = merged.get(o.path);
      const status = prev && rank[prev.status]! >= rank[o.status]! ? prev.status : o.status;
      merged.set(o.path, { status, timed: (prev?.timed ?? false) || o.durationMs !== undefined });
    }
    return { run, merged };
  };

  it('JSON: every file, the right status, absolute paths mapped into the repo, durations read', () => {
    const { run, merged } = byFile(json);
    expect(run.unattributedFailures).toBe(0);
    expect(Object.fromEntries([...merged].map(([p, v]) => [p, v.status]))).toEqual({
      'bad.test.js': 'failed',
      'broken.test.js': 'failed', // a file that doesn't load still names itself
      'ok.test.js': 'passed',
      'skip.test.js': 'skipped',
    });
    expect(merged.get('bad.test.js')!.timed).toBe(true);
  });

  it('JUnit: the same statuses, file from the path-like classname or suite name', () => {
    const { run, merged } = byFile(junit);
    expect(run.unattributedFailures).toBe(0);
    expect(Object.fromEntries([...merged].map(([p, v]) => [p, v.status]))).toEqual({
      'bad.test.js': 'failed',
      'broken.test.js': 'failed',
      'ok.test.js': 'passed',
      'skip.test.js': 'skipped',
    });
    expect(merged.get('ok.test.js')!.timed).toBe(true);
  });
});
