import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createCli, VERSION } from './cli.js';
import { TempRepo } from '../../../test/support/tempRepo.js';
import { EXIT_UNSAFE } from './commands/DoctorCommand.js';
import { EXIT_FAILURE } from './commands/ImpactCommand.js';
import { EXIT_MISSED } from './commands/ShadowCommand.js';
import { repoRelative } from './commands/WhyCommand.js';
import { parseShadowRecord } from './shadow/history.js';
import { aggregateShadow, SHADOW_RECORD_FORMAT } from '@depwave/core';

async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: string[] = [];
  const err: string[] = [];
  stdout.on('data', (chunk: Buffer) => out.push(chunk.toString()));
  stderr.on('data', (chunk: Buffer) => err.push(chunk.toString()));

  const code = await createCli().run(args, { stdout, stderr });
  return { code, stdout: out.join(''), stderr: err.join('') };
}

describe('depwave CLI', () => {
  it('prints its version', async () => {
    const { code, stdout } = await run(['--version']);
    expect(code).toBe(0);
    expect(stdout.trim()).toBe(VERSION);
  });

  it('prints one overview for no arguments, help, -h and --help', async () => {
    const outputs = await Promise.all([[], ['help'], ['-h'], ['--help']].map((args) => run(args)));
    for (const { code, stdout } of outputs) {
      expect(code).toBe(0);
      expect(stdout).toBe(outputs[0]!.stdout);
    }
    expect(outputs[0]!.stdout).toMatch(new RegExp(`^depwave ${VERSION.replace(/\./g, '\\.')}\n`));
    expect(outputs[0]!.stdout).toContain('\n  impact          List the test files a diff impacts');
  });

  it('names option values in help and errors, instead of clipanion\'s #0', async () => {
    const help = (await run(['impact', '--help'])).stdout.replace(/\x1b\[\d+m/g, '');
    expect(help).toContain('--base <rev>');
    expect(help).not.toContain('#0');
    // Descriptions line up even though the value names are longer than #0.
    const columns = help.split('\n').flatMap((line) => /^ {2}--\S+(?: <[a-z]+>)? +/.exec(line)?.[0].length ?? []);
    expect(columns.length).toBeGreaterThan(5);
    expect(new Set(columns).size).toBe(1);
    expect((await run(['impact', '--bogus'])).stdout).toContain('[--granularity <level>]');
  });

  it('answers `depwave cache` and `depwave cache --help` with its subcommands', async () => {
    for (const args of [['cache'], ['cache', '--help']]) {
      const { code, stdout } = await run(args);
      expect(code).toBe(0);
      expect(stdout).toMatch(/^Usage: depwave cache <stats\|clear>/);
    }
  });

  it('shadow history: aggregates saved shadow outputs, and --check exits 3 until the evidence is enough', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'depwave-cli-history-'));
    try {
      const shadow = { verdict: 'sound', runAll: false, basis: { selectionTested: true, complete: true }, selected: 1, ran: 2, partial: false, totalTests: 4, notRun: [], failed: ['a.test.ts'], caught: ['a.test.ts'], missed: [], unrecognized: [], unattributedFailures: 0 };
      writeFileSync(join(dir, 'one.json'), JSON.stringify({ base: 'b', head: 'h1', granularity: 'symbol', shadow }));
      writeFileSync(join(dir, 'two.json'), JSON.stringify({ base: 'b', head: 'h2', granularity: 'symbol', shadow }));

      const text = await run(['shadow', 'history', '--input', dir]);
      expect(text.code).toBe(0);
      expect(text.stdout).toMatch(/^depwave shadow history: no miss in 2 observed failures, not yet enough to show 99\.9% recall \?\n/);
      expect(text.stdout).toContain('a selective run would have skipped 75% of test files on average');

      expect((await run(['shadow', 'history', '--input', dir, '--check'])).code).toBe(EXIT_MISSED);
      expect((await run(['shadow', 'history', '--input', dir, '--check', '--target', '0.5', '--confidence', '0.5'])).code).toBe(0);

      const json = JSON.parse((await run(['shadow', 'history', '--input', dir, '--format', 'json'])).stdout);
      expect(json.history).toMatchObject({ verdict: 'gathering', runs: 2, observedFailures: 2, recall: 1 });
      expect(json.sources).toHaveLength(2);

      writeFileSync(join(dir, 'empty.json'), '');
      writeFileSync(join(dir, 'package.json'), '{"name":"x"}');
      expect((await run(['shadow', 'history', '--input', dir])).stdout).toContain(
        "  (skipped 1 empty file (a `depwave shadow` run that failed?) and 1 JSON file that isn't a shadow result)\n",
      );

      const none = await run(['shadow', 'history']);
      expect(none.code).toBe(EXIT_FAILURE);
      expect(none.stderr).toContain('shadow history needs --input');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('explains a missing --results or results file in one line', async () => {
    const missingFlag = await run(['shadow']);
    expect(missingFlag.code).toBe(EXIT_FAILURE);
    expect(missingFlag.stderr).toBe('depwave: shadow needs --results <file>: the results of a full test run (Vitest/Jest JSON or JUnit XML)\n');
    const missingFile = await run(['shadow', '--results', 'no-such-results.json']);
    expect(missingFile.stderr).toMatch(/^depwave: no-such-results\.json: file not found \(looked for .*no-such-results\.json\)\n$/);
  });

  it('says the --cwd directory is missing, not "spawn git ENOENT"', async () => {
    const missing = join(tmpdir(), 'depwave-no-such-dir', 'repo');
    expect((await run(['impact', '--cwd', missing])).stderr).toBe(`depwave: directory not found: ${missing}\n`);
  });

  it('fails with one readable line (no stack trace) outside a git repository', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'depwave-not-a-repo-'));
    try {
      const { code, stderr } = await run(['impact', '--cwd', dir]);
      expect(code).toBe(EXIT_FAILURE);
      expect(stderr).toMatch(/^depwave: git rev-parse --show-toplevel failed .*not a git repository/i);
      expect(stderr.trim().split('\n')).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats files in languages it cannot parse as data instead of crashing (Playwright: a .py helper)', async () => {
    const { repo, commit: base } = TempRepo.from(
      new Map([
        ['package.json', '{ "name": "demo" }\n'],
        ['src/a.ts', 'export const a = 1;\n'],
        ['src/font.test.ts', "import { a } from './a';\nconsole.log(a);\n"],
        ['scripts/generate_font.py', 'print("font")\n'],
      ]),
    );
    try {
      repo.write('scripts/generate_font.py', 'print("font v2")\n');
      const head = repo.commit('change the python helper');
      const { code, stdout, stderr } = await run(['impact', '--cwd', repo.dir, '--base', base, '--head', head, '--format', 'json', '--no-cache']);
      expect(stderr).toBe('');
      expect(code).toBe(0);
      const { report, plan } = JSON.parse(stdout);
      expect(report.globalTriggers).toEqual([{ kind: 'data-file', path: 'scripts/generate_font.py', scope: ['pkg:demo'] }]);
      expect(plan.groups.flatMap((g: { tests: string[] }) => g.tests)).toEqual(['src/font.test.ts']); // a test may run the script
    } finally {
      repo.dispose();
    }
  });

  it('rejects unknown output formats', async () => {
    const { code, stdout } = await run(['impact', '--format', 'xml']);
    expect(code).toBe(1);
    expect(stdout).toMatch(/format/i);
  });
});

describe('depwave cache', () => {
  it('stats reports what impact stored; clear empties it', async () => {
    const { repo, commit: base } = TempRepo.from(new Map([['package.json', '{ "name": "demo" }\n'], ['src/a.ts', 'export const a = 1;\n'], ['src/a.test.ts', "import { a } from './a';\n"]]));
    try {
      repo.write('src/a.ts', 'export const a = 2;\n');
      const head = repo.commit('change a');
      expect((await run(['impact', '--cwd', repo.dir, '--base', base, '--head', head])).code).toBe(0);

      const stats = await run(['cache', 'stats', '--cwd', repo.dir]);
      expect(stats.code).toBe(0);
      expect(stats.stdout).toMatch(/facts: +3 file\(s\)/); // a.ts at both commits + a.test.ts
      expect(stats.stdout).toMatch(/snapshots: +2 commit\(s\)/);

      const cleared = await run(['cache', 'clear', '--cwd', repo.dir]);
      expect(cleared.stdout).toMatch(/^cleared 3 facts, 0 resolutions, 2 snapshots/);
      expect((await run(['cache', 'stats', '--cwd', repo.dir])).stdout).toMatch(/facts: +0 file/);
    } finally {
      repo.dispose();
    }
  });

  it('fails with one readable line outside a git repository', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'depwave-not-a-repo-'));
    try {
      const { code, stderr } = await run(['cache', 'stats', '--cwd', dir]);
      expect(code).toBe(EXIT_FAILURE);
      expect(stderr).toMatch(/^depwave: .*not a git repository/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('depwave doctor', () => {
  it('is safe on a repository with a resolvable base, a detected runner, and no unresolved imports', async () => {
    const { repo } = TempRepo.from(
      new Map([
        ['package.json', '{ "name": "demo", "devDependencies": { "vitest": "^1.0.0" } }\n'],
        ['src/a.ts', 'export const a = 1;\n'],
        ['src/a.test.ts', "import { a } from './a';\n"],
      ]),
    );
    try {
      const { code, stdout, stderr } = await run(['doctor', '--cwd', repo.dir, '--base', 'HEAD', '--no-cache']);
      expect(stderr).toBe('');
      expect(code).toBe(0);
      expect(stdout).toMatch(/^depwave doctor: safe for selective runs ✔\n/);
      expect(stdout).toContain('tests: 1 test file across 1 package ✔\n');
      expect(stdout).toContain('cache: disabled (--no-cache) ✔\n');
    } finally {
      repo.dispose();
    }
  });

  it('is caution with an unresolved import or an undetected runner, and --strict turns that into a non-zero exit', async () => {
    const { repo } = TempRepo.from(new Map([['package.json', '{ "name": "demo" }\n'], ['src/a.test.ts', "import { x } from './missing';\n"]]));
    try {
      const plain = await run(['doctor', '--cwd', repo.dir, '--base', 'HEAD', '--no-cache']);
      expect(plain.code).toBe(0); // caution alone doesn't fail the run
      expect(plain.stdout).toMatch(/^depwave doctor: selective runs are possible, with the caveats below \?\n/);
      expect(plain.stdout).toContain('imports: 1 unresolved import ?\n');
      expect(plain.stdout).toContain('test runner not detected');

      const strict = await run(['doctor', '--cwd', repo.dir, '--base', 'HEAD', '--no-cache', '--strict']);
      expect(strict.code).toBe(EXIT_UNSAFE);
    } finally {
      repo.dispose();
    }
  });

  it('is unsafe with no test files, and reports that in json', async () => {
    const { repo } = TempRepo.from(new Map([['package.json', '{ "name": "demo" }\n'], ['src/a.ts', 'export const a = 1;\n']]));
    try {
      const { code, stdout } = await run(['doctor', '--cwd', repo.dir, '--base', 'HEAD', '--no-cache', '--format', 'json']);
      expect(code).toBe(0);
      const report = JSON.parse(stdout);
      expect(report.verdict).toBe('unsafe');
      expect(report.checks.find((c: { id: string }) => c.id === 'tests')).toMatchObject({ status: 'error' });
    } finally {
      repo.dispose();
    }
  });

  it('fails with one readable line outside a git repository', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'depwave-not-a-repo-'));
    try {
      const { code, stderr } = await run(['doctor', '--cwd', dir]);
      expect(code).toBe(EXIT_FAILURE);
      expect(stderr).toMatch(/^depwave: .*not a git repository/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('repoRelative (depwave why target paths)', () => {
  it('maps a path typed from a subdirectory, an absolute path, or a repo-relative path to the same file', () => {
    const { repo } = TempRepo.from(new Map([['packages/app/src/a.test.ts', 'export {};\n']]));
    try {
      const root = repo.dir;
      expect(repoRelative('src/a.test.ts', join(root, 'packages', 'app'), root)).toBe('packages/app/src/a.test.ts');
      expect(repoRelative(join(root, 'packages', 'app', 'src', 'a.test.ts'), root, root)).toBe('packages/app/src/a.test.ts');
      expect(repoRelative('packages/app/src/a.test.ts', join(root, 'packages'), root)).toBe('packages/app/src/a.test.ts'); // not under cwd: repo-relative
    } finally {
      repo.dispose();
    }
  });

  it('maps a file in a folder whose name starts with ".." (not a parent directory)', () => {
    const { repo } = TempRepo.from(new Map([['..tests/a.test.ts', 'export {};\n']]));
    try {
      expect(repoRelative('a.test.ts', join(repo.dir, '..tests'), repo.dir)).toBe('..tests/a.test.ts');
      expect(repoRelative(join(repo.dir, '..tests', 'a.test.ts'), repo.dir, repo.dir)).toBe('..tests/a.test.ts');
    } finally {
      repo.dispose();
    }
  });

  it('works when the cwd and the repo root are different spellings of one folder (junction / 8.3 short name)', () => {
    // Regression: Windows CI runners spell temp dirs as C:\Users\RUNNER~1\…, while git reports the long form.
    const { repo } = TempRepo.from(new Map([['src/a.test.ts', 'export {};\n']]));
    const alias = mkdtempSync(join(tmpdir(), 'depwave-alias-'));
    const link = join(alias, 'repo-link');
    try {
      symlinkSync(repo.dir, link, 'junction');
      expect(repoRelative('src/a.test.ts', link, repo.dir)).toBe('src/a.test.ts');
      expect(repoRelative('a.test.ts', join(link, 'src'), repo.dir)).toBe('src/a.test.ts');
    } finally {
      rmSync(alias, { recursive: true, force: true });
      repo.dispose();
    }
  });
});

describe('depwave graph', () => {
  it('draws packages, or one package\'s files, from a real repository; flags must make sense together', async () => {
    const { repo } = TempRepo.from(
      new Map([
        ['package.json', '{ "name": "root", "workspaces": ["packages/*"] }\n'],
        ['packages/a/package.json', '{ "name": "@x/a", "dependencies": { "@x/b": "*" } }\n'],
        ['packages/a/src/a.ts', "import { b } from '@x/b';\nexport const a = b;\n"],
        ['packages/b/package.json', '{ "name": "@x/b", "main": "src/b.ts" }\n'],
        ['packages/b/src/b.ts', 'export const b = 1;\n'],
      ]),
    );
    try {
      const packages = await run(['graph', '--cwd', repo.dir, '--no-cache']);
      expect(packages.code).toBe(0);
      expect(packages.stdout).toBe('flowchart LR\n  n0["@x/a"]\n  n1["@x/b"]\n  n2["root"]\n  n0 --> n1\n');

      const files = await run(['graph', '--cwd', repo.dir, '--level', 'file', '--package', '@x/a', '--format', 'json', '--no-cache']);
      expect(JSON.parse(files.stdout)).toEqual({
        level: 'file',
        package: '@x/a',
        nodes: [
          { id: '@x/b', kind: 'package' },
          { id: 'packages/a/src/a.ts', kind: 'file' },
        ],
        edges: [{ from: 'packages/a/src/a.ts', to: '@x/b', kind: 'imports' }],
      });

      const bad = await run(['graph', '--cwd', repo.dir, '--package', '@x/a']);
      expect(bad.code).toBe(EXIT_FAILURE);
      expect(bad.stderr).toBe('depwave: --package needs --level file\n');
    } finally {
      repo.dispose();
    }
  });
});

describe('depwave shadow', () => {
  const results = (dir: string, failing: string[], passing: string[]) => {
    const file = join(dir, 'results.json');
    const entry = (path: string, status: string) => ({ name: join(dir, path), status, assertionResults: [{ status }] });
    writeFileSync(file, JSON.stringify({ testResults: [...failing.map((p) => entry(p, 'failed')), ...passing.map((p) => entry(p, 'passed'))] }));
    return file;
  };

  it('exits 0 when every failing test was selected, and 3 naming the test when one was missed', async () => {
    const { repo, commit: base } = TempRepo.from(
      new Map([
        ['package.json', '{ "name": "demo" }\n'],
        ['src/a.ts', 'export const a = 1;\n'],
        ['src/b.ts', 'export const b = 1;\n'],
        ['src/a.test.ts', "import { a } from './a';\nconsole.log(a);\n"],
        ['src/b.test.ts', "import { b } from './b';\nconsole.log(b);\n"],
      ]),
    );
    try {
      repo.write('src/a.ts', 'export const a = 2;\n');
      const head = repo.commit('change a');
      const args = ['shadow', '--cwd', repo.dir, '--base', base, '--head', head, '--no-cache'];

      const caught = await run([...args, '--results', results(repo.dir, ['src/a.test.ts'], ['src/b.test.ts'])]);
      expect(caught.code).toBe(0);
      expect(caught.stdout).toContain('all 1 failing test file selected ✔');
      expect(caught.stdout).toContain('a selective run would have run 1 of 2 test files (50% skipped)');

      const missed = await run([...args, '--results', results(repo.dir, ['src/b.test.ts'], ['src/a.test.ts']), '--format', 'json']);
      expect(missed.code).toBe(EXIT_MISSED);
      expect(JSON.parse(missed.stdout).shadow).toMatchObject({ verdict: 'missed', missed: ['src/b.test.ts'], caught: [], selected: 1, ran: 2 });

      const md = await run([...args, '--results', results(repo.dir, ['src/b.test.ts'], []), '--format', 'markdown']);
      expect(md.stdout).toContain('#### 🕵️ Shadow check: 1 failing test file NOT selected ❌');
      expect(md.stdout).toContain('> - `src/b.test.ts`');
    } finally {
      repo.dispose();
    }
  });

  it('diagnoses each miss: symbol narrowing, an unresolved import on the way, or no path at all', async () => {
    const { repo, commit: base } = TempRepo.from(
      new Map([
        ['package.json', '{ "name": "demo" }\n'],
        ['src/util.ts', 'export const a = () => 1;\nexport const b = () => 2;\n'],
        ['src/narrow.test.ts', "import { a } from './util';\nconsole.log(a());\n"],
        ['src/loader.ts', "import schema from './gen/schema';\nexport const load = () => schema;\n"],
        ['src/unres.test.ts', "import { load } from './loader';\nconsole.log(load());\n"],
        ['src/c.ts', 'export const c = 1;\n'],
        ['src/c.test.ts', "import { c } from './c';\nconsole.log(c);\n"],
        ['src/alone.test.ts', 'console.log(1);\n'],
      ]),
    );
    try {
      repo.write('src/util.ts', 'export const a = () => 1;\nexport const b = () => 3;\n');
      repo.write('src/c.ts', 'export const c = 2;\n');
      const head = repo.commit('change b and c');
      const failing = ['src/narrow.test.ts', 'src/unres.test.ts', 'src/c.test.ts', 'src/alone.test.ts'];
      const args = ['shadow', '--cwd', repo.dir, '--base', base, '--head', head, '--no-cache', '--results', results(repo.dir, failing, [])];

      const json = await run([...args, '--format', 'json']);
      expect(json.code).toBe(EXIT_MISSED);
      const { shadow } = JSON.parse(json.stdout);
      expect(shadow.caught).toEqual(['src/c.test.ts']);
      expect(shadow.diagnoses).toEqual([
        { path: 'src/alone.test.ts', kind: 'no-path', reaches: 1, reachesChanged: [], unresolved: [] },
        { path: 'src/narrow.test.ts', kind: 'narrowed', reaches: 2, reachesChanged: ['src/util.ts'], unresolved: [] },
        { path: 'src/unres.test.ts', kind: 'unresolved', reaches: 2, reachesChanged: [], unresolved: [{ from: 'src/loader.ts', specifier: './gen/schema', reason: 'not-found' }] },
      ]);

      const text = (await run(args)).stdout;
      expect(text).toContain('  missed: src/narrow.test.ts\n    it depends on changed src/util.ts as a whole file, but not on what changed in it, so symbol-level analysis ruled it out');
      expect(text).toContain("  missed: src/unres.test.ts\n    an import on its path didn't resolve, so depwave couldn't follow it: src/loader.ts → './gen/schema' (not-found)");
      expect(text).toContain('  missed: src/alone.test.ts\n    none of the 1 file it depends on (itself included) changed');

      // The hint holds: whole-file analysis catches the narrowed one.
      const file = JSON.parse((await run([...args, '--format', 'json', '--granularity', 'file'])).stdout);
      expect(file.shadow.caught).toContain('src/narrow.test.ts');
    } finally {
      repo.dispose();
    }
  });

  it('contract: what `shadow --format json` writes, `shadow history` reads back whole, diagnoses and test time included', async () => {
    const { repo, commit: base } = TempRepo.from(
      new Map([
        ['package.json', '{ "name": "demo" }\n'],
        ['src/a.ts', 'export const a = 1;\n'],
        ['src/a.test.ts', "import { a } from './a';\nconsole.log(a);\n"],
        ['src/loader.ts', "import x from './gen/x';\nexport const load = () => x;\n"],
        ['src/b.test.ts', "import { load } from './loader';\nconsole.log(load());\n"],
      ]),
    );
    try {
      repo.write('src/a.ts', 'export const a = 2;\n');
      const head = repo.commit('change a');
      const file = join(repo.dir, 'results.json');
      const entry = (path: string, status: string, start: number, end: number) => ({ name: join(repo.dir, path), status, startTime: start, endTime: end, assertionResults: [{ status }] });
      writeFileSync(file, JSON.stringify({ testResults: [entry('src/a.test.ts', 'failed', 0, 300), entry('src/b.test.ts', 'failed', 0, 700)] }));

      const out = await run(['shadow', '--cwd', repo.dir, '--base', base, '--head', head, '--no-cache', '--results', file, '--format', 'json']);
      expect(out.code).toBe(EXIT_MISSED);
      const written = JSON.parse(out.stdout);
      expect(written).toMatchObject({ format: SHADOW_RECORD_FORMAT, depwave: VERSION, head });
      expect(written.shadow).toMatchObject({ caught: ['src/a.test.ts'], missed: ['src/b.test.ts'], time: { totalMs: 1000, selectedMs: 300 } });

      const record = parseShadowRecord(out.stdout, 'record.json');
      if (typeof record === 'string') throw new Error(record);
      expect(record.shadow).toEqual(written.shadow); // nothing lost or reshaped on the way
      expect(record.depwave).toBe(VERSION);
      expect(Date.parse(record.committedAt!)).not.toBeNaN(); // the head commit's date, for --since and --min-weeks
      const history = aggregateShadow([record]);
      expect(history).toMatchObject({ observedFailures: 2, caught: 1, missed: 1, timedRuns: 1 });
      expect(history.timeReduction).toBeCloseTo(0.7);
      expect(history.misses).toEqual([{ path: 'src/b.test.ts', count: 1, heads: [head], category: 'unresolved-import' }]);
    } finally {
      repo.dispose();
    }
  });

  it('is inconclusive on partial results, naming what has no result, with savings against every test file', async () => {
    const files = new Map([['package.json', '{ "name": "demo" }\n']]);
    for (const name of ['a', 'b']) {
      files.set(`src/${name}.ts`, `export const ${name} = 1;\n`);
      for (const n of [1, 2, 3]) files.set(`src/${name}${n}.test.ts`, `import { ${name} } from './${name}';\nconsole.log(${name});\n`);
    }
    const { repo, commit: base } = TempRepo.from(files);
    try {
      repo.write('src/a.ts', 'export const a = 2;\n');
      const head = repo.commit('change a');
      const args = ['shadow', '--cwd', repo.dir, '--base', base, '--head', head, '--no-cache'];

      // Only the selected a-tests ran and passed: the b-tests have no result, so nothing proves a b-failure would be caught.
      const partial = await run([...args, '--results', results(repo.dir, [], ['src/a1.test.ts', 'src/a2.test.ts', 'src/a3.test.ts'])]);
      expect(partial.code).toBe(0);
      expect(partial.stdout).toContain('no miss seen, but 3 of 6 test files have no result ?');
      expect(partial.stdout).toContain('a selective run would have run 3 of 6 test files (50% skipped)');
      expect(partial.stdout).toContain('no result for: src/b1.test.ts, src/b2.test.ts and src/b3.test.ts');

      // A failure outside the repository: no recognized file, and the failure can't be traced.
      const none = await run([...args, '--results', results(repo.dir, ['../elsewhere/x.test.ts'], []), '--format', 'json']);
      expect(none.code).toBe(0);
      expect(JSON.parse(none.stdout).shadow).toMatchObject({ verdict: 'inconclusive', selected: 3, ran: 0, partial: true, totalTests: 6 });

      // Every test file reported: now a pass is a real pass.
      const complete = await run([...args, '--results', results(repo.dir, [], [...files.keys()].filter((p) => p.endsWith('.test.ts')))]);
      expect(complete.stdout).toContain('no failures, nothing to miss ✔');
    } finally {
      repo.dispose();
    }
  });

  it('fails fast on a results file with no tests, before analyzing anything', async () => {
    const { repo } = TempRepo.from(new Map([['package.json', '{ "name": "demo" }\n']]));
    try {
      const file = join(repo.dir, 'empty.json');
      writeFileSync(file, '{ "testResults": [] }');
      const { code, stderr } = await run(['shadow', '--cwd', repo.dir, '--base', 'does-not-exist', '--results', file]);
      expect(code).toBe(EXIT_FAILURE);
      expect(stderr).toMatch(/^depwave: no test files found in .*empty\.json/);
    } finally {
      repo.dispose();
    }
  });
});
