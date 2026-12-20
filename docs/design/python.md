# Design: Python support

- **Status:** Proposed
- **Date:** 2026-12-20
- **Scope:** CPython source, analyzed statically (depwave never runs `pip`, `poetry`, `uv` or the code itself). pip +
  venv first (`requirements*.txt`, `setup.py`/`setup.cfg`, or a plain PEP 621 `pyproject.toml`), then Poetry and uv
  workspaces. Single-package repos and simple multi-package monorepos (src-layout and flat-layout, namespace
  packages). Conda environments, Cython (`.pyx`), and Jupyter notebooks are out of scope, but a change to one of them
  must still select tests (see [Conservative rules](#conservative-rules)).

## Goal

`depwave impact`, `depwave why`, `depwave shadow` and `depwave shadow history` work on a Python repository: given a
diff, depwave selects the pytest files that can be affected, and shadow mode measures whether it missed one.

As with JavaScript and the [Java design](java.md), missing a test is worse than selecting an extra one
([ADR 0004](../adr/0004-soundness-over-precision.md)). Every place below where Python can hide a dependency gets a
conservative rule, and the first release analyzes whole files only; symbol-level precision is a later milestone, once
shadow mode shows file-level analysis is sound (same order Java is following).

Python is also where the project's own "languages are a pluggable port, not a hardcoded assumption" claim gets its
first real test: `LanguageId`, `LANGUAGE_EXTENSIONS` (`.py`, `.pyi`), the `TestFramework` and `TestPlanGroup.runner`
unions already carry `'python'` and `'pytest'` as reserved values with nothing behind them yet — added early, with no
adapter, exactly so this design has somewhere to plug in without touching the core model.

### Non-goals for the first version

- Conda environments, Cython/`.pyx`, Jupyter notebooks, and anything that needs `PYTHONPATH` set outside the
  repository (CI-only environment variables depwave can't read from git).
- Symbol-level analysis of Python (functions, methods, classes). A changed Python file is a whole-file change, as
  Java's first version is.
- Running `pip`, `poetry`, `uv`, or the code. depwave reads the repository through git, as it does for JavaScript and
  the planned Maven support, and prints test arguments; it doesn't install anything or execute a single line of
  Python.
- Understanding framework conventions beyond the conservative rules below (Django, Flask, FastAPI, pytest plugins).
- `unittest`-style discovery that doesn't also match pytest's own file-name patterns (see
  [Test detection](#test-detection)).

## Why Python fits, and where it doesn't

depwave's core (graph, impact prediction, test selection, shadow mode, caching, reports) doesn't know any language.
Languages come in through four ports, and Python needs an implementation of each:

| Port | JavaScript/TypeScript today | Java (planned) | Python |
|---|---|---|---|
| `LanguageAdapter` (parser) | Tree-sitter TS/TSX grammars, `extract.ts` | Tree-sitter Java grammar, `extractJava` | Tree-sitter Python grammar, new `extractPython` |
| `WorkspacePort` | pnpm, npm, yarn, Nx and Turbo workspaces from `package.json` | Maven modules from `pom.xml` | pip/venv, Poetry or uv from `pyproject.toml` / `setup.cfg` / `setup.py` |
| `ResolverPort` | `ModuleResolver`: a specifier is a path, probed on disk | A type index: a name is a class, looked up among declared types | A `sys.path` simulation: a specifier is a path, probed against declared source roots |
| Test runner | Vitest and Jest JSON, JUnit XML with file paths | JUnit XML from Surefire/Gradle, which name classes, not files | pytest's own JUnit XML, which already names the file (see [Shadow mode](#shadow-mode)) |

Resolution is closer to JavaScript's than to Java's: `import foo.bar.baz` names a module path, not an arbitrary
simple name visible by scope, so there's no wildcard-import ambiguity to resolve (problem 1 in Java's doc barely
applies: `from foo import *` exists, but it's an explicit statement, not implicit visibility). Where Python is harder
than both:

1. **Import machinery is dynamic by design.** `importlib.import_module(name)`, `__import__(name)`, imports inside
   `if TYPE_CHECKING:` (type-only, never runs) or a `try: import ujson except ImportError: import json` fallback
   (either could run), and a `sys.path` a program mutates at runtime (rare, but real for plugin directories). None of
   this is unusual Python; it's routine.
2. **Which directory is "the package root" isn't declared anywhere a Java or JS project would declare it.** A
   relative import (`from . import sibling`, `from ..pkg import x`) resolves against the importing file's *package*,
   and a file's package depends on the layout (src-layout vs. flat-layout) and on whether `__init__.py` files exist at
   every level up to a source root, or the directory is an implicit namespace package (PEP 420, no `__init__.py`
   anywhere). There's no single manifest field to read this from, the way Maven's `<sourceDirectory>` or
   `tsconfig.json`'s `rootDir` give Java and TypeScript an authoritative answer.
3. **Frameworks connect code by convention, not by a dominant one like Spring's component scan.** Django's app
   registry and signal receivers, Flask/FastAPI route registration via decorators, and pytest's own plugin and
   fixture system (`conftest.py`, `pytest11` entry points) all create dependencies no `import` shows. The Python
   ecosystem is more fragmented than Java's here, so the conservative rules below lean on one blanket rule
   (`conftest.py`) rather than naming every framework up front.

Problem 1 shapes the dynamic-import rule, problem 2 shapes the resolver, problem 3 shapes the conservative rules —
the same three-way split Java's doc uses.

## Parsing: `PythonAdapter`

A new `LanguageAdapter` with `id: 'python'` and `extensions: ['.py', '.pyi']` — already reserved in `LanguageId` and
`LANGUAGE_EXTENSIONS`, so `languageFromPath` already recognizes a `.py` file; it just has no adapter behind it, which
is today's CLI test for the opposite case: a `.py` file is treated as a non-source "data" change a package's tests
depend on, instead of crashing the run. That test keeps passing for repositories without this adapter; it changes
once `python` is a registered `LanguageAdapter`.

**Grammar.** `tree-sitter-python.wasm`, vendored into `packages/parser/grammars` like the TypeScript and (planned)
Java grammars: copied from the npm package with its license and a SHA-256, no new runtime dependency.

**Facts.** The extractor fills the existing `FileFacts` with no new field — unlike Java's `javaPackage`, a Python
file's package is derivable purely from its path and nearby `__init__.py` files, so the *resolver* derives it
(below) instead of the parser recording it:

| Python construct | Fact |
|---|---|
| `import foo.bar` | `ImportFact { kind: 'static', specifier: 'foo.bar', bindings: [{ imported: '*', local: 'foo' }] }` |
| `import foo.bar as fb` | `ImportFact { kind: 'static', specifier: 'foo.bar', bindings: [{ imported: '*', local: 'fb' }] }` |
| `from foo.bar import baz` | `ImportFact { kind: 'static', specifier: 'foo.bar', bindings: [{ imported: 'baz', local: 'baz' }] }` |
| `from foo.bar import baz as b` | as above, `local: 'b'` |
| `from foo.bar import *` | `ImportFact { kind: 'static', specifier: 'foo.bar', bindings: [{ imported: '*', local: '*' }] }`: depends on the whole target module, like a barrel's `export * from` |
| `from . import sibling` / `from .sibling import x` / `from ..pkg import y` | a relative `ImportFact`, dot count kept (as `pattern`, reused rather than adding a field) so the resolver can walk up that many package levels from the importing file |
| `if TYPE_CHECKING: import foo` | `ImportFact { kind: 'type', … }`: excluded from runtime impact, included for type-check impact, exactly like `import type` today |
| Top-level `def`, `class`, module-level assignment | `SymbolFact`, `exported` true unless the name starts with `_` (PEP 8 convention, approximate: a leading underscore is usually "private" but not enforced) |
| `__all__ = [...]` | not a new fact: it only changes what `from module import *` is understood to reach, which the wildcard rule above already treats as "the whole module" — reading `__all__` precisely is a precision step for later, not a soundness one |
| A name used as a call, attribute access, base class, decorator, or type annotation | `ReferenceFact` |
| `importlib.import_module("foo.bar")` with a literal | `ImportFact { kind: 'dynamic', specifier: 'foo.bar' }` |
| `importlib.import_module(expr)`, `__import__(expr)` | `ImportFact { kind: 'dynamic' }` with no specifier: a wildcard, like a fully dynamic `import()` in JS |
| Module-level code outside `if __name__ == '__main__':` | `hasSideEffects: true` |

Python has no `export` statement, so `exports: []` always; a module's public surface for `from x import *` is handled
through the wildcard import rule above, not through `ExportFact`.

The extractor stays a pure function of one file's content, same as every other adapter. It doesn't decide what a
relative import resolves to on disk, or what package a file belongs to: that needs the rest of the repository, so the
resolver does it.

## Resolution: simulating `sys.path`, not a type index

Unlike Java (a name is a class, found through a type index built from declarations), Python resolution looks more
like `ModuleResolver`'s path probing — the difference is what counts as a root to probe from.

**Source roots.** depwave builds an ordered list per workspace package, from what it can read through git, closest to
how Python itself would see it without executing anything:

1. A `src/` directory next to the package's manifest, if one exists (src-layout).
2. The manifest's own directory (flat-layout): the common case for a single top-level package or a simple script
   repo.
3. Anything a manifest declares explicitly: `[tool.setuptools] package-dir`, Poetry's `packages = [{ include = …,
   from = … }]`, or a `.pth`-style path addition committed to the repo. An addition depwave can't read (an
   environment variable, a `.pth` file generated at install time, code that mutates `sys.path`) is never guessed;
   an import that doesn't resolve against a known root is `unresolved`, the same conservative outcome as JavaScript's
   "not found" today, not a silently dropped edge.

**Absolute import** (`import foo.bar.baz` or `from foo.bar import baz`) is tried against each source root in order:
`root/foo/bar/baz.py`, `root/foo/bar/baz/__init__.py`, or — PEP 420 — `root/foo/bar/baz/` existing as a directory with
no `__init__.py` anywhere on the path, which is still a valid (namespace) package, matched by directory presence
alone rather than a file.

**Relative import** (`from . import x`, `from ..pkg import y`) resolves from the *importing file's own package*,
found by walking up from its directory while `__init__.py` files (or namespace-package directories) continue up to a
source root; N leading dots means N − 1 levels up from that package before resolving the rest of the specifier.

**External.** A top-level name that doesn't resolve under any source root is treated as external — the standard
library or a third-party distribution — the same soundness stance `ModuleResolver` takes for bare specifiers into
`node_modules`: no edge, but it can still be surfaced through `FileNode.externals`, which already exists for exactly
this.

**Where it plugs in.** As Java's doc proposes, `createResolver(rev, inventory)` becomes
`createResolver(rev, inventory, facts)` behind a `CompositeResolver` that routes by the importing file's language:
JavaScript and TypeScript to `ModuleResolver`, Python to a new `PythonResolver` built from the source roots above. No
project-wide index is needed the way Java's type index is, since a Python specifier is a path, not a simple name that
could mean several different declarations — resolution stays closer to today's per-file probing, with its own
`ResolverPort.configHash` covering the source-root list so the snapshot cache invalidates when it changes.

## Workspace: pip/venv, Poetry, or uv

A new `WorkspacePort` implementation, chosen by root markers, the same layered way `WorkspaceDiscovery` already picks
between pnpm, npm/yarn, Nx and Turbo:

- `pyproject.toml` with a `[tool.poetry]` table → **Poetry**. Packages come from `packages = [...]` when declared,
  else the default src-layout/flat-layout guess above.
- `pyproject.toml` with `[tool.uv.workspace]` → **uv workspace**: `members` (and `exclude`) are glob patterns, read
  exactly like pnpm's `packages:` patterns.
- `pyproject.toml` with a PEP 621 `[project]` table and neither of the above, or a bare `setup.cfg`/`setup.py` → a
  **plain pip/setuptools package**. `requirements*.txt`, `constraints.txt`, `Pipfile`, and lockfiles (below) list
  third-party dependencies for `externals`, never for graph edges.
- Several `pyproject.toml`/`setup.py` files under common patterns (`packages/*`, `services/*`) with no root workspace
  table at all → treated the way Nx's `implicitDependencies` layer on top of a base tool: discovered as implicit
  packages rather than left as one giant package, on the same permissive "we found more than one manifest" basis.

`WorkspaceTool` gains `'pip'`, `'poetry'` and `'uv'`.

**Dependencies between internal packages.** Poetry's path dependencies (`{ path = "../other", develop = true }`) and
uv's workspace members (`other = { workspace = true }`) become `DEPENDS_ON` edges, exactly like pnpm's `workspace:*`
today. A plain pip/pyproject repository with no such declaration has no internal dependency edges to find — same as a
single-package JS repo with no `workspaces` field — so every file simply shares the one implicit package.

## Lockfiles

`requirements.txt`/`requirements-*.txt`, `Pipfile.lock`, `poetry.lock` and `uv.lock` plug into the existing
`LockfilePort` the same way pnpm/npm/Yarn Berry do today: a change is narrowed to the packages whose *resolved*
third-party dependencies changed, not every package in the workspace. `requirements.txt` has no separate "declared
vs. resolved" split the way `package.json`/lockfile pairs do; depwave treats a line changing as that one dependency's
resolution changing, conservatively covering both an upgrade and a `-c constraints.txt` pin crossing into a different
resolved set.

## Test detection

A Python file is a test file when its name matches what pytest collects by default: `test_*.py` or `*_test.py`
(configurable through `[tool.pytest.ini_options] python_files` in `pyproject.toml`, or `pytest.ini`/`tox.ini`/
`setup.cfg`'s `[pytest]`/`[tool:pytest]` sections — the same place `python_classes` and `python_functions` could widen
or narrow it further, read the same way depwave already reads other tool config). This also catches most
`unittest.TestCase` subclasses in practice, since pytest can collect and run them as long as the file name matches;
a `unittest`-only project that names its files outside pytest's patterns and runs exclusively via
`python -m unittest discover` is a known, documented gap for the first version (see
[Non-goals](#non-goals-for-the-first-version)).

Files outside pytest's own name pattern are never test files, even with test-like names
(`src/billing/test_fixtures_factory.py` that happens to start with `test_` but lives outside what the configured
roots would collect is treated per pytest's own `testpaths`, when set, the same conservative way Java's design treats
a pom's Surefire `<includes>`).

## Change analysis: what a change seeds

`DiffAnalyzer` gains Python and packaging rules, all conservative:

| Changed | Seeds |
|---|---|
| A `.py`/`.pyi` file | the whole file (no symbol narrowing in the first version) |
| `requirements*.txt`, `constraints.txt`, `Pipfile(.lock)`, `poetry.lock`, `uv.lock` | the packages whose resolved third-party dependencies changed, exactly like a JS lockfile today |
| A package's `pyproject.toml`, `setup.cfg` or `setup.py` | that package and everything depending on it, like a `package.json` edit |
| The root `pyproject.toml` when it configures a workspace (Poetry/uv members) or repo-wide tool settings (`ruff`, `black`, `mypy`, `[tool.pytest.ini_options]`) | everything: a build- or test-config-wide change, like `tsconfig.json` today |
| `conftest.py` | every test file at or below its directory (pytest fixture scope can't be traced without running fixtures — see the conservative rule below, which this is really a special case of) |
| `pytest.ini`, `tox.ini`, `setup.cfg` `[pytest]`/`[tool:pytest]` | everything (test collection/config change, like `jest.config` today) |
| `.python-version`, a committed interpreter/toolchain pin | everything (toolchain change, like `.nvmrc` today) |

## Conservative rules

These cover problem 3 above: dependencies no `import` shows. Each one widens selection, and each needs a fixture that
fails without it.

- **`conftest.py` fixtures.** A test file depends on every `conftest.py` from its own directory up to the repository
  root, even with no import: pytest injects fixtures by name, invisibly to any import graph. This is the baseline
  rule; it's also the main lever for the open question below, since it's the one rule cheap enough to apply
  everywhere without picking out individual frameworks.
- **Dynamic import.** `importlib.import_module`/`__import__` with a literal depends on that module; with anything
  else, a wildcard dependency on the importing file's whole package — the same shape as JavaScript's fully dynamic
  `import(expr)`.
- **Wildcard import.** `from x import *` depends on the whole of `x`, covered under [Parsing](#parsing-pythonadapter)
  above, not a separate rule.
- **Framework auto-registration** (Django's app registry and signal receivers, Flask/FastAPI route decorators,
  pytest plugins declared via `pytest11` entry points in `pyproject.toml`). The first version doesn't special-case
  any of these by name — unlike Java, where `@SpringBootTest` is one dominant, easy-to-spot annotation, Python's
  ecosystem doesn't have one convention to key off cheaply. They're covered by the blanket `conftest.py` rule insofar
  as the fixtures that boot an app (a Django `client` fixture, a Flask test-client fixture) typically live in a
  `conftest.py`; a narrower, framework-aware rule is a precision step for later, informed by mutation replay (see the
  open question below).
- **Compiled/native modules** (`.so`/`.pyd` extension modules, Cython output that isn't source in the repo): external,
  unresolved, the same as "not found" — never silently skipped.

## Granularity

Like Java, Python starts and stays file-level under both `--granularity symbol` and `file`: Python contributes no
symbol-level edges, so every dependency on a Python file is on `file:F`, which keeps the invariant that symbol-level
impact is always a subset of file-level impact. Symbol-level Python (a changed function seeds only its callers) would
need enough type information to bind `invoice.total()` to a specific `Invoice.total` — harder than Java's nominal
typing, since Python has no declared types to index by default — so it's a later milestone, likely needing a narrower
heuristic (or an opt-in type-checker-backed mode, if `tsconfig`-style precision ever lands for TypeScript) rather than
full inference.

## Shadow mode

This is where Python is structurally simpler than Java. pytest's own `--junitxml=report.xml` has written a `file`
attribute on each `<testcase>` for a long time, naming the test file's path directly — unlike Surefire/Gradle, which
only write a Java `classname`. depwave's existing JUnit XML parser (`packages/cli/src/shadow/testResults.ts`) already
prefers `testcase.file` first, before falling back to a path-like `classname`, so **no class-to-file mapping layer is
needed for pytest** the way Java's design proposes one for JUnit's `classname`. Once `.py` test files are recognized
by the graph, shadow mode should work against pytest's JUnit XML with no change to the parser at all — the validation
work is confirming that attribute survives across pytest versions and common plugins (`pytest-xdist` parallel runs,
`pytest-cov`), not building new plumbing.

## Running the selected tests

`TestPlanGroup.runner` gains no new value — `'pytest'` is already in the union, reserved the same way `'python'` is
in `LanguageId`. The plan prints runner-ready arguments; depwave still runs nothing:

```console
pytest tests/test_billing.py tests/test_tax.py
```

No node-ID (`::TestClass::test_method`) selection in the first version, since it's file-level only, matching the
whole-file granularity above; per-test-case selection is a later milestone, alongside symbol-level Python.

## Validation

1. **Fixtures** under `fixtures/python-*` (a `python-mixed/` entry is already in the project's planned fixture list):
   absolute vs. relative imports, a namespace package split across two directories, `from x import *`,
   `importlib.import_module` with a literal and with an expression, `conftest.py` fixture usage with no import, a
   Poetry workspace with a path dependency, a uv workspace, a plain pip project with `requirements.txt`, and a
   compiled-extension import. Each gets a test that fails without its rule, same as Java's plan.
2. **Soundness tests.** File-level only, since there's no narrower mode yet (unlike Java and JS, there's no
   file-level-vs-symbol-level comparison to make until symbol-level Python exists): every test reachable through the
   resolver is selected.
3. **Mutation replay** on one or two real open-source Python projects (ideally one Django and one plain-library
   project), the same way Java's plan proposes: break a function body, run the full suite, record it with
   `depwave shadow`. Every failing test must be selected. Results go in [benchmarks.md](../benchmarks.md).
4. Then shadow mode in real CI, as for JavaScript and the planned Java support.

## Milestones

Each is one PR, merged with `pnpm check` green and its fixtures, mirroring Java's plan:

1. **Parser.** Vendor the grammar, add `PythonAdapter` and its facts, with extraction tests. Not registered yet: a
   changed `.py` file keeps today's "unsupported source, treated as data" handling (the existing CLI test for this
   exact fallback) until milestone 3 can actually link Python files to each other.
2. **Workspace and triggers.** pip/Poetry/uv detection, lockfile triggers, manifest and tool-config triggers, and
   Python test detection.
3. **Resolver.** Source-root discovery, absolute and relative resolution, namespace packages, external detection,
   `CompositeResolver` routing. After this, `depwave impact` works on a Python repository.
4. **Shadow mode and runner.** Confirm pytest's JUnit `file` attribute across versions/plugins, `pytest` test-plan
   groups and arguments.
5. **Validation** on real repositories (mutation replay), and the README and docs.

Later: symbol-level Python, `unittest discover`-only projects, Conda, notebooks, narrower framework-aware
conservative rules (replacing the blanket `conftest.py` rule where mutation replay shows it's too coarse).

## Open questions

- **How much Django/Flask/FastAPI-awareness in v1?** The blanket `conftest.py` rule is sound but, in an app-heavy
  repository, may leave little reduction (similar to Java's Spring question, but Python's frameworks are more varied,
  so there's no single annotation to look for). Measure the reduction with mutation replay before adding any
  framework-specific rule.
- **Mixed repositories.** A repository with both a `package.json` workspace and Python packages (a JS frontend next
  to a Python backend, or a data-science monorepo) needs both a JS/TS and a Python `WorkspacePort` active at once.
  Same compromise Java's open questions raise for its own "mixed repositories" case — resolve both once, rather than
  separately per language.
- **`sys.path` additions depwave can't see** (a CI-only `PYTHONPATH`, a generated `.pth` file). The resolver treats
  anything it can't read from git as absent, which is conservative (more `unresolved`, never a dropped edge) but can
  be noisy in a repository that relies on one. Surfacing this clearly through `depwave doctor`'s unresolved-imports
  check, rather than a special case, is the planned mitigation.
