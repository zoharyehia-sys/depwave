# Design: Java support

- **Status:** Proposed
- **Date:** 2026-12-15
- **Scope:** Java source in Maven projects first, Gradle second. Kotlin, Scala and Groovy are out of scope, but a change
  to one of their files must still select tests (see [Conservative rules](#conservative-rules)).

## Goal

`depwave impact`, `depwave why`, `depwave shadow` and `depwave shadow history` work on a Java repository: given a diff,
depwave selects the JUnit test classes that can be affected, and shadow mode measures whether it missed one.

As with JavaScript, missing a test is worse than selecting an extra one ([ADR 0004](../adr/0004-soundness-over-precision.md)).
Every place below where Java can hide a dependency gets a conservative rule, and the first release analyzes whole files
only. Symbol-level precision for Java comes later, once shadow mode shows file-level analysis is sound.

### Non-goals for the first version

- Gradle builds (milestone 5), Kotlin and other JVM languages, Android projects, Bazel and Buck.
- Symbol-level analysis of Java (methods, fields). A changed Java file is a whole-file change.
- Running Maven or Gradle. depwave reads the repository through git, as it does for JavaScript, and prints test
  arguments; it doesn't build anything.
- Understanding framework conventions beyond the conservative rules below (Spring, Jakarta EE, Micronaut, Quarkus).

## Why Java fits, and where it doesn't

depwave's core (graph, impact prediction, test selection, shadow mode, caching, reports) doesn't know any language.
Languages come in through four ports, and Java needs an implementation of each:

| Port | JavaScript/TypeScript today | Java |
|---|---|---|
| `LanguageAdapter` (parser) | Tree-sitter TypeScript/TSX grammars, `extract.ts` | Tree-sitter Java grammar, new `extractJava` |
| `WorkspacePort` | pnpm, npm, yarn, Nx and Turbo workspaces from `package.json` | Maven modules from `pom.xml` |
| `ResolverPort` | `ModuleResolver`: a specifier is a path, probed on disk (oxc as oracle) | A **type index**: a name is a class, looked up among declared types |
| Test runner | Vitest and Jest JSON, JUnit XML with file paths | JUnit XML from Surefire and Gradle, which name classes, not files |

Java is easier than JavaScript in one way: an import names a class exactly (`import com.acme.billing.Invoice;`), with no
`index.ts`, extension probing, `paths` aliases or conditional exports. It is harder in three:

1. **Code can use a class without importing it.** Classes in the same package, and every class behind a wildcard
   import (`import com.acme.billing.*;`), are visible by their simple name. Most dependencies inside a package have no
   import line at all.
2. **A file name doesn't always say which classes it declares.** A file can declare package-private top-level classes
   besides the one it's named after, so `Helper` may live in `Invoice.java`.
3. **Frameworks connect code at runtime.** Spring finds `@Component` classes by scanning packages, `ServiceLoader` reads
   `META-INF/services`, and reflection loads classes by string. None of these show up as a reference to the class.

Problems 1 and 2 decide the resolver design. Problem 3 decides the conservative rules.

## Parsing: `JavaAdapter`

A new `LanguageAdapter` with `id: 'java'` and `extensions: ['.java']`. `LanguageId` and `LANGUAGE_EXTENSIONS` gain
`java`.

**Grammar.** `tree-sitter-java.wasm`, vendored into `packages/parser/grammars` like the TypeScript grammars (copied from
the npm package with its license and SHA-256, no new dependency). No Java facts are cached before the adapter is
registered, so `PARSER_VERSION` only needs a bump when Java extraction changes after that.

**Facts.** The extractor fills the existing `FileFacts` (no model change except one optional field):

| Java construct | Fact |
|---|---|
| `package com.acme.billing;` | `FileFacts.javaPackage = 'com.acme.billing'` (new optional field; absent for the default package) |
| `import com.acme.Foo;` | `ImportFact { kind: 'static', specifier: 'com.acme.Foo', bindings: [{ imported: 'Foo', local: 'Foo' }] }` |
| `import com.acme.*;` | `ImportFact { kind: 'static', specifier: 'com.acme.*' }` |
| `import static com.acme.Util.helper;` and `.*` | an import of the class `com.acme.Util` |
| Top-level `class`, `interface`, `enum`, `record`, `@interface` | `SymbolFact`, `exported: true` when `public` |
| Nested types | `SymbolFact` with `parent`, named `Outer.Inner` |
| A capitalized simple name used as a type or qualifier (field and parameter types, `new X()`, `X.call()`, `extends`, `implements`, annotations, generics, `catch`, `X.class`, casts, `instanceof`) | `ReferenceFact { kind: 'type' or 'extends', to: 'X' }` |
| A fully qualified name in code (`com.acme.Foo x`) | `ReferenceFact { to: 'com.acme.Foo' }` |
| `Class.forName("com.acme.Foo")` with a string literal | `ImportFact { kind: 'dynamic', specifier: 'com.acme.Foo' }` |
| `Class.forName(expr)`, `ClassLoader.loadClass(expr)` | `ImportFact { kind: 'dynamic' }` without a specifier: a wildcard, like `import(expr)` |
| Static initializers, `static` field initializers | `hasSideEffects: true` |

The extractor stays a pure function of one file's content. It doesn't decide what a simple name refers to: that needs
other files, so the linker does it.

## Resolution: a type index, not a path probe

`ModuleResolver` turns a specifier into a path by probing files. That can't work for Java (problems 1 and 2 above), so
Java gets its own resolver built from what the files *declare*.

**`JavaTypeIndex`**, built once per revision from the facts of every `.java` file:

```
fully qualified name → files declaring it
com.acme.billing.Invoice        → services/billing/src/main/java/com/acme/billing/Invoice.java
com.acme.billing.Helper         → services/billing/src/main/java/com/acme/billing/Invoice.java   (secondary class)
com.acme.billing.Invoice.Line   → …/Invoice.java                                                    (nested, via Outer.Inner)
package com.acme.billing        → every file in the package, across modules
```

Keying by declared names instead of paths handles secondary classes and files in a directory that doesn't match their
package. A name declared in two files (two modules with the same class, or a main and a test copy) maps to both, and a
reference to it depends on both. That may select more tests than needed, but never fewer.

**Where it plugs in.** The pipeline parses every file before it builds the resolver, but `createResolver(rev, inventory)`
doesn't receive the facts. It becomes `createResolver(rev, inventory, facts)`, and a `CompositeResolver` routes by the importing file's language: JavaScript
and TypeScript to `ModuleResolver`, Java to `JavaResolver`. The index's hash joins `configHash`, so the snapshot cache
invalidates when any declaration changes.

**Resolving a simple name** (`Invoice` used in `com.acme.billing.InvoiceService`) follows the Java Language
Specification's order, and depends on every candidate that exists, not just the first:

1. A type declared in the same file (including nested types).
2. A single-type import whose last segment matches (`import com.acme.tax.Invoice;`).
3. A type in the same package (any module): `com.acme.billing.Invoice`.
4. A type behind each wildcard import: `com.acme.tax.*` → `com.acme.tax.Invoice`.
5. `java.lang.*` and anything not in the index: external (JDK or a library), no edge.

The compiler stops at the first match. depwave adds edges for steps 2–4 together, because a change can make an earlier
candidate appear or disappear (adding `com.acme.billing.Invoice` shadows the wildcard one). When a file is added or
deleted, the files that use its simple name are re-linked through the index, which the snapshot cache already covers by
hashing it.

A qualified name (`Invoice.Line`, `com.acme.Foo`) resolves its first segment as above, then walks nested types.
A name that matches nothing in the index is either external or a variable, not an error: Java reports no unresolved
imports for simple names. Only an explicit import of a `com.acme…` name that the index doesn't have and that isn't in a
dependency is reported as unresolved (usually generated code, see below).

**Module visibility.** A file can only use classes from its own Maven module and the modules it depends on (plus
`test` scope for test sources). The first version ignores this and searches the whole repository: it can only add edges.
Restricting lookups to the module's dependencies is a precision step for later.

## Workspace: Maven modules

A new `MavenWorkspace` adapter for `WorkspacePort`, chosen when the repository root has a `pom.xml`. It reads poms
through git with the XML parser depwave already uses for JUnit (`saxes`).

- **Modules.** Start at the root `pom.xml`, follow `<modules>`, and include modules listed in any `<profile>` (the
  build may enable one). Each module is a `WorkspacePackage`: `name` = `groupId:artifactId` (the `groupId` inherited
  from `<parent>` when missing), `root` = its directory, `manifestPath` = its `pom.xml`.
- **Dependencies between modules.** A `<dependency>` whose `groupId:artifactId` is another module in the build becomes
  a `DEPENDS_ON` edge, in any scope, including `<type>test-jar</type>`. Versions are ignored: modules in one build use
  each other's sources. A `<parent>` that is a module counts as a dependency too.
- **Sources.** `src/main/java` and `src/test/java`, or the `<sourceDirectory>` and `<testSourceDirectory>` the pom sets.
  Every other `.java` file still gets parsed and linked; only test detection uses these roots.
- **Properties** (`${revision}`, `${project.groupId}`) are substituted from the pom and its parents. A coordinate that
  still contains `${` after that matches every module, which adds edges rather than dropping them.
- `WorkspaceTool` gains `'maven'` (and `'gradle'` later).

## Test detection

A Java file is a test file when it is under a test source root and its name matches what Surefire and Failsafe run by
default: `Test*.java`, `*Test.java`, `*Tests.java`, `*TestCase.java`, `IT*.java`, `*IT.java`, `*ITCase.java`. Other files
under a test root are test helpers: tests that use them depend on them through ordinary edges.

Files outside a test root with a test-like name (`src/main/java/…/TestDataFactory.java`) are not tests. A pom that
configures Surefire `<includes>` overrides the defaults for its module; when the pom configures them in a way depwave
can't read, every file in the module's test roots counts as a test (selected more often, never missed).

## Change analysis: what a change seeds

`DiffAnalyzer` gains Java and Maven rules, all conservative:

| Changed | Seeds |
|---|---|
| A `.java` file | The whole file (no symbol narrowing in the first version) |
| A module's `pom.xml` | That module and every module depending on it, transitively. Like a package manifest today |
| The root `pom.xml`, or any pom used as a `<parent>` | Everything: it can change dependency versions, plugins and compiler settings for every module |
| `.mvn/**`, `mvnw`, `mvnw.cmd`, `maven-wrapper.properties`, `toolchains.xml` | Everything (toolchain, like `.nvmrc` today) |
| `src/main/resources/**`, `src/test/resources/**` | Every test of that module and of the modules depending on it. Resources are read by name at runtime (Spring config, SQL, templates, `META-INF/services`), so no edge shows who uses them |
| A Kotlin, Scala or Groovy source in a Java module | Every test of that module and its dependents: depwave can't read it, so anything may use it |
| Generated-source inputs (`*.proto`, OpenAPI specs, `*.avsc`, `*.xsd`) | Every test of their module and its dependents |

## Conservative rules

These cover problem 3: dependencies no reference shows. Each one widens selection, and each gets a fixture that fails
without it.

- **Spring and other container tests.** A test class annotated with `@SpringBootTest`, `@ContextConfiguration`,
  `@WebMvcTest`, `@DataJpaTest`, `@WebFluxTest`, `@JsonTest`, `@RestClientTest`, or another `@*Test` slice from
  `org.springframework`, loads an application context that can contain any scanned bean. It depends on every main
  source file of its module and of the modules it depends on. This is the same rule as a JavaScript test that spawns
  processes. Quarkus (`@QuarkusTest`) and Micronaut (`@MicronautTest`) get the same rule.
- **Reflection.** `Class.forName` and `loadClass` with a literal depend on that class; with anything else they are a
  wildcard on the file's module.
- **ServiceLoader and resources.** Covered by the resource rule above.
- **Generated code.** Types produced at build time (Lombok's are in the same file, so they're fine; MapStruct, protobuf,
  OpenAPI and jOOQ generate new classes) aren't in git, so imports of them resolve to nothing. An import of a name in
  one of the repository's own packages (a prefix of some indexed package) that the index lacks is reported as
  unresolved, and the importing file depends on its module's generated-source inputs. depwave already reports
  unresolved imports in every run; `depwave doctor` will count them.
- **Default package.** Classes without a `package` line can see each other: same rule as a package, keyed by module.

## Granularity

`--granularity symbol` is the default, and it must not narrow Java. Java files are linked at file level under both
granularities: their symbols aren't seeded separately, and every dependency on a Java file is on `file:F`, which keeps
the invariant that symbol-level impact is a subset of file-level impact. Symbol-level Java (a changed method seeds only
its callers) needs the types of local variables to bind `invoice.total()` to `Invoice.total`, which Tree-sitter doesn't
give. It's a later milestone, possibly with a type-aware mode like TypeScript's planned one.

## Shadow mode

Surefire writes `target/surefire-reports/TEST-<class>.xml`, Failsafe `target/failsafe-reports/`, and Gradle
`build/test-results/<task>/TEST-<class>.xml`. depwave already parses this XML, but these reports name a test by class
(`classname="com.acme.billing.InvoiceTest"`), not by file, so today every failure would be unattributed and every run
`inconclusive`.

- **Mapping classes to files.** After the head graph is built, a JUnit test whose `classname` isn't path-like is looked
  up in the head's `JavaTypeIndex`. JUnit 5 `@Nested` classes (`InvoiceTest$WhenOverdue`) and parameterized suffixes
  (`[1]`) are stripped to the top-level class first. A name that maps to several files counts for all of them. A name
  that maps to none stays unattributed, so the run stays inconclusive, as it should.
- **Order of work.** `toShadowRun` runs before analysis today. Java results keep their class names until the head
  graph exists, then map. JavaScript results are unaffected.
- **A module that didn't compile** writes no report. Its tests have no result and appear in `notRun`, so the run is
  `inconclusive`, never `sound`.
- `shadow history`, recall, test time and miss diagnosis work unchanged: they only see file paths.

## Running the selected tests

`TestPlanGroup.runner` gains `'maven'` (and `'gradle'`). Groups are per module, and the plan prints arguments for the
runner; depwave still runs nothing:

```console
mvn -pl services/billing -am test -Dtest='com.acme.billing.InvoiceTest,com.acme.billing.TaxTest' -Dsurefire.failIfNoSpecifiedTests=false
```

`-am` builds the modules it depends on. `-Dsurefire.failIfNoSpecifiedTests=false` keeps the build from failing in
modules with no selected test.

## Validation

The design is only as good as shadow mode says it is. Before Java support is called usable:

1. **Fixtures** under `fixtures/java-*`: same-package use without imports, wildcard imports and shadowing,
   secondary top-level classes, nested classes, static imports, `Class.forName`, a Spring test, resources, a
   multi-module build with `test-jar`, a Kotlin file in a Java module, and a generated-source import. Each gets a test
   that fails without its rule.
2. **Soundness tests** like the JavaScript ones: for each fixture, file-level and symbol-level selections are equal
   (Java is file-level under both), and every test reachable through the type index is selected.
3. **Mutation replay** on two or three real open-source Maven projects (one with Spring Boot, one multi-module): for a
   sample of main-source files, break a method body, run the full test suite, and record it with `depwave shadow`. Every
   failing test must be selected. This produces evidence far faster than waiting for real CI failures, and the results
   go in [benchmarks.md](../benchmarks.md) with the reduction measured.
4. Then shadow mode in real CI, as for JavaScript.

## Milestones

Each is one PR, merged with `pnpm check` green and its fixtures:

1. **Parser.** `java` language, vendored grammar, `JavaAdapter` and its facts, with extraction tests. The adapter isn't
   registered yet: as a source file, a changed `.java` file would reach no test until milestone 3 links Java names, so
   until then `.java` files keep today's handling.
2. **Maven workspace and triggers.** `MavenWorkspace`, the pom and toolchain triggers, resource and generated-source
   rules, and Java test detection.
3. **Type index and linking.** `JavaTypeIndex`, `JavaResolver`, `CompositeResolver`, `createResolver` taking facts,
   simple- and qualified-name resolution, the conservative rules, and the fixtures and soundness tests. After this,
   `depwave impact` works on a Maven repository.
4. **Shadow mode and runner.** Class-to-file mapping for JUnit XML, `maven` test plan groups and arguments.
5. **Gradle.** `settings.gradle(.kts)` and `build.gradle(.kts)` are programs, not data. Read `include(...)` and
   `project(':x')` dependencies statically; when a build script does anything depwave can't read, treat every module as
   depending on every other. Optionally read a project graph that an init script wrote in CI.
6. **Validation** on real repositories (mutation replay), and the README and docs.

Later: module-scoped lookups, narrowing pom changes to changed dependencies, symbol-level Java, Kotlin.

## Open questions

- **How much Spring?** The container-test rule is sound but selects all of a module's code for every Spring test, which
  may leave little reduction in Spring-heavy modules. Reading `@ComponentScan` packages and `@Import` classes could
  narrow it; measure the reduction with mutation replay first.
- **Gradle project graph.** Reading build scripts statically will be wrong for some builds. Is an opt-in init script that
  writes the graph in CI an acceptable second source, given that depwave otherwise needs no build tool?
- **Mixed repositories.** A repository with both a `package.json` workspace and Maven modules needs both workspace
  adapters at once. The first version can take the root's: a root `pom.xml` means Maven.
