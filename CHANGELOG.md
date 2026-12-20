# Changelog

depwave follows [Semantic Versioning](https://semver.org). Until 1.0, a minor version can change selection rules, the
CLI and the JSON output.

## Unreleased

- **`depwave doctor`:** says whether a repository is safe for selective runs right now: git and the merge base,
  workspace detection, unresolved imports (dynamic ones called out separately), the test runner and test files, and
  cache health. Each check is `ok`, `warning` or `error`; the overall verdict is `safe`, `caution` or `unsafe`.
  `--strict` exits with 5 unless it's `safe`, for gating CI before trusting selective runs. `--format json` or
  `markdown` for scripts and PR comments.

## 0.1.0-alpha.0 (2026-12-19)

The first npm release. It's an alpha: run it in
[shadow mode](https://github.com/zoharyehia-sys/depwave#shadow-mode) next to your full test suite, and don't skip tests
based on it yet.

```bash
npm install --global depwave@alpha
```

It analyzes JavaScript and TypeScript monorepos (`.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, `.cjs`, `.mts`, `.cts`). Java is
in progress and not part of this release.

Requires Node.js 22 or later and git. The install has no build step: depwave is one bundled file, SQLite comes
prebuilt for Linux, macOS and Windows, and the parser is WebAssembly.

- **Test selection:** `depwave impact` selects the test files a diff can reach, through a symbol-level graph of both
  revisions, across barrel files and workspace packages. `--granularity file` follows whole files instead.
- **Explanations:** `depwave why` shows the chain from a change to a test, or why a test wasn't selected.
- **Shadow mode:** `depwave shadow` checks every failure of a full test run against the selection, reading Vitest and
  Jest JSON and JUnit XML. Its JSON says what each verdict rests on: whether the run tested the selection, and whether
  every test file had a result. With durations in the results, it reports the test time a selective run would have
  spent, not just the share of files it skips.
- **Miss diagnosis:** every missed test comes with where to look: the changed file it depends on as a whole when
  symbol-level analysis ruled it out, imports on its path that didn't resolve, or that nothing it depends on changed
  (flaky, or a dependency no import shows).
- **Shadow history:** `depwave shadow history` adds up the shadow results CI saved into observed recall, an exact
  confidence bound, how many more failures the evidence needs, and the test files and time saved. `--since <date>`
  counts only commits after a fix, `--min-weeks <n>` asks for evidence over time, and `--check` exits with 3 until
  the evidence shows the target recall. Records are versioned, so later releases can still read them.
- **Lockfiles:** pnpm, npm and Yarn Berry changes are narrowed to the packages whose resolved dependencies changed.
- **Changes no import expresses:** rules for configs, CI definitions, toolchain files, data files and snapshots, plus
  `[depwave:all]` in a commit message to select everything.
- **Other commands:** `depwave cycles` lints for import cycles, and `depwave graph` draws the dependency graph as
  Mermaid or Graphviz.
- **GitHub Action:** a job summary, a sticky pull request comment, a cached analysis, a full run outside pull
  requests, and a `shadow-report` output to save each run's shadow result for `shadow history`
  ([workflow snippets](https://github.com/zoharyehia-sys/depwave/blob/main/docs/github-action.md#shadow-history)).
