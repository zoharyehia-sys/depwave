import type { ImportFact, ReferenceFact, ReferenceKind, SourceLocation, SymbolFact, SymbolKind } from '@depwave/core';
import type { Node } from 'web-tree-sitter';
import { TokenStream } from '../../hash.js';
import { countParseErrors, MODULE, type ExtractedFacts } from '../typescript/extract.js';

/** Type declarations, and the symbol kind each one gets. Records are classes; annotation types are interfaces. */
const TYPE_DECLARATIONS: Readonly<Record<string, SymbolKind>> = {
  class_declaration: 'class',
  record_declaration: 'class',
  enum_declaration: 'enum',
  interface_declaration: 'interface',
  annotation_type_declaration: 'interface',
};

/** Where a type's members live: nested types are found in these. */
const TYPE_BODIES = new Set(['class_body', 'interface_body', 'enum_body', 'enum_body_declarations', 'annotation_type_body']);

/** `var` is a type_identifier to the grammar, but names no type. */
const NOT_A_TYPE = new Set(['var']);

/** Methods that load a class by name at runtime. */
const LOADS_CLASS = new Set(['forName', 'loadClass']);

/**
 * Extracts what one Java file declares and uses, with no knowledge of other files: the package, imports, every type it
 * declares (nested ones as `Outer.Inner`), and every name it uses as a type. It doesn't decide what a simple name
 * refers to: same-package classes and wildcard imports need no import line, so that takes the declarations of other
 * files, and the linker does it (docs/design/java.md).
 *
 * Facts are shaped for whole-file analysis: imports and references say which types a file needs, symbols say which
 * types it declares. Methods and fields aren't symbols yet.
 */
export function extractJavaFacts(root: Node, source: string, path: string): ExtractedFacts {
  const tokens = new TokenStream(root, source);
  const extractor = new JavaExtractor(tokens);
  extractor.run(root);
  return {
    path,
    language: 'java',
    ...(extractor.javaPackage === undefined ? {} : { javaPackage: extractor.javaPackage }),
    imports: extractor.imports,
    exports: [],
    symbols: extractor.symbols,
    references: [...extractor.references.values()],
    hasSideEffects: extractor.hasSideEffects,
    moduleHash: tokens.combinedHash(extractor.moduleNodes),
    parseErrors: countParseErrors(root),
  };
}

class JavaExtractor {
  javaPackage: string | undefined;
  readonly imports: ImportFact[] = [];
  readonly symbols: SymbolFact[] = [];
  /** Keyed by `from`, `kind` and `to`: one fact per use, at its first location. */
  readonly references = new Map<string, ReferenceFact>();
  /** Static initializers and static fields that run code: loading the class runs them. */
  hasSideEffects = false;
  /** The package line and imports: what `moduleHash` covers. */
  readonly moduleNodes: Node[] = [];

  constructor(private readonly tokens: TokenStream) {}

  run(root: Node): void {
    for (const node of root.namedChildren) {
      if (node.type === 'package_declaration') {
        this.moduleNodes.push(node);
        const name = node.namedChildren.find((c) => c.type === 'scoped_identifier' || c.type === 'identifier');
        if (name) this.javaPackage = name.text;
        this.uses(node, MODULE); // annotations on the package (package-info.java)
      } else if (node.type === 'import_declaration') {
        this.moduleNodes.push(node);
        this.importDeclaration(node);
      } else if (TYPE_DECLARATIONS[node.type]) {
        this.typeDeclaration(node, undefined);
      } else if (node.type !== 'comment' && node.type !== 'line_comment' && node.type !== 'block_comment') {
        this.moduleNodes.push(node); // a module declaration (module-info.java), or code the grammar couldn't place
        this.uses(node, MODULE);
      }
    }
  }

  /**
   * `import a.b.C;` binds C. `import a.b.*;` binds nothing by name: what it brings in depends on what `a.b` declares.
   * `import static a.b.C.m;` and `import static a.b.C.*;` need the class `a.b.C`: kept as written, so the linker finds
   * the longest prefix that is a type, just as it does for an import of a nested type (`import a.b.C.Inner;`).
   */
  private importDeclaration(node: Node): void {
    const name = node.namedChildren.find((c) => c.type === 'scoped_identifier' || c.type === 'identifier');
    if (!name) return;
    const onDemand = node.namedChildren.some((c) => c.type === 'asterisk');
    const last = name.text.slice(name.text.lastIndexOf('.') + 1);
    this.imports.push({
      kind: 'static',
      specifier: onDemand ? `${name.text}.*` : name.text,
      bindings: onDemand ? [] : [{ imported: last, local: last }],
      loc: location(node),
    });
  }

  private typeDeclaration(node: Node, parent: string | undefined): void {
    const simple = node.childForFieldName('name')?.text;
    if (!simple) return;
    const name = parent === undefined ? simple : `${parent}.${simple}`;
    const modifiers = node.namedChildren.find((c) => c.type === 'modifiers');
    this.symbols.push({
      name,
      kind: TYPE_DECLARATIONS[node.type]!,
      exported: modifiers?.children.some((m) => m.type === 'public') ?? false,
      span: { startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1, startByte: node.startIndex, endByte: node.endIndex },
      bodyHash: this.tokens.hash(node),
      ...(parent === undefined ? {} : { parent }),
    });

    // The header: annotations, type parameters, `extends` and `implements` (records: their components too).
    for (const child of node.namedChildren) {
      if (TYPE_BODIES.has(child.type) || child.type === 'identifier') continue;
      const kind: ReferenceKind = child.type === 'superclass' || child.type === 'super_interfaces' || child.type === 'extends_interfaces' ? 'extends' : 'type';
      this.uses(child, name, kind);
    }
    const body = node.namedChildren.find((c) => TYPE_BODIES.has(c.type));
    if (body) this.typeBody(body, name);
  }

  private typeBody(body: Node, owner: string): void {
    for (const member of body.namedChildren) {
      if (TYPE_DECLARATIONS[member.type]) {
        this.typeDeclaration(member, owner);
      } else if (member.type === 'enum_body_declarations') {
        this.typeBody(member, owner);
      } else {
        if (member.type === 'static_initializer' || (member.type === 'field_declaration' && isStatic(member) && runsCode(member))) this.hasSideEffects = true;
        this.uses(member, owner);
      }
    }
  }

  /**
   * Every name `node` uses as a type, recorded from `from`:
   *  - type positions (`type_identifier`, `scoped_type_identifier`), whatever their case: the grammar knows they're types;
   *  - annotations (`@Service`, `@org.junit.Test`);
   *  - in expressions, the qualifier of a call, field access or method reference when it starts with a capital letter
   *    (`Totals.of()`, `Status.PAID`, `Foo::bar`), or a fully qualified name (`com.acme.Money.ZERO` gives
   *    `com.acme.Money`). A lower-case qualifier is a variable or a package by convention, not a class;
   *  - `Class.forName` and `loadClass`: an import of the named class, or of anything when the name isn't a literal.
   * Nested type declarations are skipped: typeDeclaration visits them with their own name.
   */
  private uses(node: Node, from: string, kind: ReferenceKind = 'type'): void {
    const stack: Array<[Node, ReferenceKind]> = [[node, kind]];
    while (stack.length > 0) {
      const [current, currentKind] = stack.pop()!;
      switch (current.type) {
        case 'type_identifier':
          if (!NOT_A_TYPE.has(current.text)) this.reference(from, current.text, currentKind, current);
          continue;
        case 'scoped_type_identifier': {
          const name = typeName(current.text);
          if (name) this.reference(from, name, currentKind, current);
          // Type arguments and annotations inside it (`Map.@NonNull Entry<K, V>`) are still uses.
          for (const child of current.namedChildren) if (child.type !== 'type_identifier' && child.type !== 'scoped_type_identifier') stack.push([child, currentKind]);
          continue;
        }
        case 'marker_annotation':
        case 'annotation': {
          const name = current.childForFieldName('name');
          if (name) {
            const type = typeName(name.text) ?? name.text;
            this.reference(from, type, 'type', name);
          }
          const args = current.childForFieldName('arguments');
          if (args) stack.push([args, currentKind]);
          continue;
        }
        case 'method_invocation':
          this.classLoad(current, from);
          this.qualifier(current.childForFieldName('object'), from);
          break;
        case 'field_access':
          this.qualifier(current.childForFieldName('object'), from);
          break;
        case 'method_reference':
          this.qualifier(current.namedChildren[0] ?? null, from);
          break;
      }
      if (current !== node && TYPE_DECLARATIONS[current.type] && current.parent && TYPE_BODIES.has(current.parent.type)) continue;
      // A class declared inside a method or as an anonymous class body is still this type's code.
      for (let i = current.namedChildCount - 1; i >= 0; i--) {
        const child = current.namedChild(i);
        if (child) stack.push([child, currentKind]);
      }
    }
  }

  /** `Totals` in `Totals.of()`, `com.acme.Money` in `com.acme.Money.ZERO`. Field accesses inside are visited anyway. */
  private qualifier(object: Node | null, from: string): void {
    if (!object || (object.type !== 'identifier' && object.type !== 'field_access')) return;
    const name = typeName(dotted(object));
    if (name) this.reference(from, name, 'reference', object);
  }

  /** `Class.forName("com.acme.Plugin")` depends on that class; with a computed name, on anything. */
  private classLoad(call: Node, from: string): void {
    const name = call.childForFieldName('name')?.text;
    if (!name || !LOADS_CLASS.has(name)) return;
    const object = call.childForFieldName('object');
    if (name === 'forName' && object?.text !== 'Class' && object?.text !== 'java.lang.Class') return;
    const first = call.childForFieldName('arguments')?.namedChildren[0];
    const literal = first?.type === 'string_literal' && first.namedChildren.every((c) => c.type === 'string_fragment') ? first.text.slice(1, -1) : undefined;
    this.imports.push({ kind: 'dynamic', ...(literal ? { specifier: literal } : {}), bindings: [], from, loc: location(call) });
  }

  private reference(from: string, to: string, kind: ReferenceKind, node: Node): void {
    const key = `${from}\u0000${kind}\u0000${to}`;
    if (!this.references.has(key)) this.references.set(key, { kind, from, to, loc: location(node) });
  }
}

/**
 * The part of a dotted name that names a type: up to and including the first segment that starts with a capital
 * (`com.acme.Money.ZERO` → `com.acme.Money`, `Outer.Inner` → `Outer`). Undefined when no segment does: a variable
 * (`invoice.total`) or a package. The linker resolves the rest (nested types) from what files declare.
 */
export function typeName(name: string): string | undefined {
  const segments = name.split('.');
  const index = segments.findIndex((s) => /^\p{Lu}/u.test(s));
  return index === -1 ? undefined : segments.slice(0, index + 1).join('.');
}

/** `a.b.C` for a chain of field accesses on an identifier; anything else (a call, `this`) gives its text, ignored. */
function dotted(node: Node): string {
  if (node.type === 'identifier') return node.text;
  const object = node.childForFieldName('object');
  const field = node.childForFieldName('field');
  if (node.type === 'field_access' && object && field && (object.type === 'identifier' || object.type === 'field_access')) return `${dotted(object)}.${field.text}`;
  return '';
}

function isStatic(member: Node): boolean {
  return member.namedChildren.some((c) => c.type === 'modifiers' && c.children.some((m) => m.type === 'static'));
}

/** A field whose initializer calls something or creates an object: `static final Map<…> M = new HashMap<>()`. */
function runsCode(field: Node): boolean {
  const stack = field.namedChildren.filter((c) => c.type === 'variable_declarator');
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.type === 'method_invocation' || current.type === 'object_creation_expression') return true;
    stack.push(...current.namedChildren);
  }
  return false;
}

function location(node: Node): SourceLocation {
  return { line: node.startPosition.row + 1, col: node.startPosition.column + 1 };
}
