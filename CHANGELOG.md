# Changelog

depwave follows [Semantic Versioning](https://semver.org). Until 1.0, a minor version can change selection rules, the
CLI and the JSON output.

## Unreleased

- **Groundwork for Java** ([design](docs/design/java.md)): the Tree-sitter Java grammar and a Java fact extractor
  (package, imports, declared types, names used as types, `Class.forName`). Not turned on yet: `.java` files are handled
  as before until depwave can link Java names.
- **Shadow evidence has a date and a version:** `depwave shadow --format json` records the head commit's date
  (`committedAt`). `shadow history` shows the period the evidence covers and, across depwave versions, each one's runs
  and misses. `--since <date>` counts only later commits, so a fixed miss no longer keeps the verdict at `missed` for
  good, and `--min-weeks <n>` holds `ready` back until the evidence spans that many weeks.
- **Shadow records are versioned:** `depwave shadow --format json` writes `format` and `depwave`, and `shadow history`
  refuses a newer format, even inside a folder, instead of misreading it or skipping it as "not a record".
- **Tests that hold shadow mode to its contracts:** real Vitest JSON and JUnit output parsed on every run, the CLI's
  JSON read back whole by `shadow history`, and accounting invariants over hundreds of generated runs.
- **CI** no longer uploads an empty `depwave-shadow.json` when `depwave shadow` crashes.
- **Test time in shadow mode:** with durations in the results (Vitest/Jest JSON start and end times, JUnit `time`),
  `depwave shadow` reports the test time a selective run would have spent next to the share of files it skips, and
  `shadow history` the share of test time saved across runs. On depwave's own repository a change skipped 40% of test
  files but saved 8% of test time. JSON: `shadow.time`, `history.timeReduction`.
- **`shadow history` reads records from older depwave versions** instead of skipping them: without `partial` a run counts
  as incomplete, and without `totalTests` it's left out of the reduction. On this repository's CI that's 19 records
  from the first shadow releases. Empty files (CI saving the output of a failed `depwave shadow`) are reported apart
  from unrelated JSON.
- **Action:** a `shadow-report` output, the path to the run's shadow result, so CI can upload it and add the runs up
  with `depwave shadow history`. [docs/github-action.md](docs/github-action.md#shadow-history) has the two workflow
  snippets, and this repository runs it weekly (`shadow-history.yml`).
- **`depwave shadow history`:** adds up saved `depwave shadow --format json` outputs into observed recall, an exact
  confidence bound, how many more failures the evidence needs, and the average reduction. Misses are labeled flaky, test
  discovery or unexplained. `--check` exits with 3 until the evidence shows the target recall.
- **Miss diagnosis:** every test `depwave shadow` reports as missed comes with where to look, read from the head
  graph: the changed file it depends on as a whole when symbol-level analysis ruled it out, the imports on its path
  that didn't resolve, or that nothing it depends on changed (flaky, or a dependency no import shows). JSON:
  `shadow.diagnoses`. `shadow history` uses them to label misses `unresolved-import` or `symbol-narrowing`.
- **Fix:** `--head WORKTREE` no longer fails with `git hash-object … Unable to hash <dir>/` when the working tree holds
  an untracked nested git repository. It's skipped, like a submodule.
- **Fix:** `shadow` and `why` no longer treat a folder whose name starts with `..` (such as `..tests/`) as outside the
  repository. A failure there used to count as untraceable.
- **Fix:** the `shadow` text report mentions failures it couldn't trace to a file even when the run also had a miss.

## 0.1.0-alpha.0 (2026-11-18)

The first npm release. It's an alpha: run it in
[shadow mode](https://github.com/zoharyehia-sys/depwave#shadow-mode) next to your full test suite, and don't skip tests
based on it yet.

```bash
npm install --global depwave@alpha
```

Requires Node.js 22 or later and git. The install has no build step: depwave is one bundled file, SQLite comes
prebuilt for Linux, macOS and Windows, and the parser is WebAssembly.

- **Test selection:** `depwave impact` selects the test files a diff can reach, through a symbol-level graph of both
  revisions, across barrel files and workspace packages. `--granularity file` follows whole files instead.
- **Explanations:** `depwave why` shows the chain from a change to a test, or why a test wasn't selected.
- **Shadow mode:** `depwave shadow` checks every failure of a full test run against the selection, reading Vitest and
  Jest JSON and JUnit XML. Its JSON says what each verdict rests on: whether the run tested the selection, and whether
  every test file had a result.
- **Lockfiles:** pnpm, npm and Yarn Berry changes are narrowed to the packages whose resolved dependencies changed.
- **Changes no import expresses:** rules for configs, CI definitions, toolchain files, data files and snapshots, plus
  `[depwave:all]` in a commit message to select everything.
- **Other commands:** `depwave cycles` lints for import cycles, and `depwave graph` draws the dependency graph as
  Mermaid or Graphviz.
- **GitHub Action:** a job summary, a sticky pull request comment, a cached analysis, and a full run outside pull
  requests.
