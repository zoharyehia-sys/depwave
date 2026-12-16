import type { FileFacts } from '@depwave/core';
import { describe, expect, it } from 'vitest';
import { ASTParser } from '../../ASTParser.js';
import { LanguageRegistry } from '../../LanguageRegistry.js';
import type { TreeSitterLanguageAdapter } from '../../treeSitter.js';
import { typeName } from './extract.js';
import { JavaAdapter } from './JavaAdapter.js';

const parser = new ASTParser(new LanguageRegistry<TreeSitterLanguageAdapter>().register(new JavaAdapter()));

async function parse(content: string, path = 'src/main/java/com/acme/billing/Invoice.java'): Promise<FileFacts> {
  for await (const facts of parser.extract([{ path, content, language: 'java', contentHash: 'h' }])) return facts;
  throw new Error('no facts');
}

const refs = (facts: FileFacts, from?: string) =>
  facts.references
    .filter((r) => from === undefined || r.from === from)
    .map((r) => `${r.kind}:${r.to}`)
    .sort();

const INVOICE = `package com.acme.billing;

import com.acme.tax.Rate;
import com.acme.util.*;
import static com.acme.Util.helper;
import static org.junit.jupiter.api.Assertions.*;

/** An invoice. */
@Service
public class Invoice extends Base<Line> implements Comparable<Invoice>, java.io.Serializable {
  static final Map<String, Rate> RATES = new HashMap<>();
  private Line line;

  @Autowired Invoice(Customer customer) { this.line = new Line(customer); }

  public Total total() throws BillingException {
    var lines = List.of(line);
    Runnable r = Audit::log;
    return Totals.of(lines, com.acme.money.Money.ZERO, Status.PAID, Foo.class, invoice.amount);
  }

  static class Line { Price price; }
  enum Status { PAID; Status() {} }
  interface Callback { void done(Result r); }
}

class Helper { Invoice owner; }
`;

describe('Java facts', () => {
  it('reads the package and every import, keeping static and on-demand imports as written', async () => {
    const facts = await parse(INVOICE);
    expect(facts.language).toBe('java');
    expect(facts.javaPackage).toBe('com.acme.billing');
    expect(facts.parseErrors).toBe(0);
    expect(facts.imports.map(({ kind, specifier, bindings }) => ({ kind, specifier, bindings }))).toEqual([
      { kind: 'static', specifier: 'com.acme.tax.Rate', bindings: [{ imported: 'Rate', local: 'Rate' }] },
      { kind: 'static', specifier: 'com.acme.util.*', bindings: [] },
      { kind: 'static', specifier: 'com.acme.Util.helper', bindings: [{ imported: 'helper', local: 'helper' }] },
      { kind: 'static', specifier: 'org.junit.jupiter.api.Assertions.*', bindings: [] },
    ]);
  });

  it('declares every type, nested ones as Outer.Inner, secondary top-level classes too, public ones exported', async () => {
    const facts = await parse(INVOICE);
    expect(facts.symbols.map((s) => [s.name, s.kind, s.exported, s.parent ?? null])).toEqual([
      ['Invoice', 'class', true, null],
      ['Invoice.Line', 'class', false, 'Invoice'],
      ['Invoice.Status', 'enum', false, 'Invoice'],
      ['Invoice.Callback', 'interface', false, 'Invoice'],
      ['Helper', 'class', false, null],
    ]);
    expect(facts.exports).toEqual([]);
  });

  it('records every name used as a type: declarations, generics, annotations, qualifiers, FQNs, class literals', async () => {
    const facts = await parse(INVOICE);
    expect(refs(facts, 'Invoice')).toEqual([
      'extends:Base',
      'extends:Comparable',
      'extends:Invoice',
      'extends:Line',
      'extends:java.io.Serializable',
      'reference:Audit',
      'reference:List',
      'reference:Status',
      'reference:Totals',
      'reference:com.acme.money.Money',
      'type:Autowired',
      'type:BillingException',
      'type:Customer',
      'type:Foo',
      'type:HashMap',
      'type:Line',
      'type:Map',
      'type:Rate',
      'type:Runnable',
      'type:Service',
      'type:String',
      'type:Total',
    ]);
    // `var` names no type; `invoice.amount` and `line` are variables, not classes.
    expect(facts.references.some((r) => r.to === 'var' || r.to.startsWith('invoice') || r.to === 'line')).toBe(false);
    expect(refs(facts, 'Invoice.Line')).toEqual(['type:Price']);
    expect(refs(facts, 'Invoice.Callback')).toEqual(['type:Result']);
    expect(refs(facts, 'Helper')).toEqual(['type:Invoice']);
  });

  it('a static field that runs code or a static block has side effects; a plain class has none', async () => {
    expect((await parse(INVOICE)).hasSideEffects).toBe(true);
    expect((await parse('package a; class A { static { init(); } }')).hasSideEffects).toBe(true);
    expect((await parse('package a; class A { static final int N = 3; int m() { return new A().hashCode(); } }')).hasSideEffects).toBe(false);
  });

  it('Class.forName with a literal imports that class; with anything else, anything', async () => {
    const facts = await parse(`package a;
class Loader {
  Object a() throws Exception { return Class.forName("com.acme.Plugin"); }
  Object b(String n) throws Exception { return getClass().getClassLoader().loadClass(n); }
  Object c() { return Other.forName("not.a.Class"); }
}`);
    expect(facts.imports.map(({ kind, specifier, from }) => ({ kind, specifier, from }))).toEqual([
      { kind: 'dynamic', specifier: 'com.acme.Plugin', from: 'Loader' },
      { kind: 'dynamic', specifier: undefined, from: 'Loader' },
    ]);
  });

  it('records, interfaces, annotation types and anonymous classes', async () => {
    const facts = await parse(`package a;
public record Point(Coordinate x, @NonNull Coordinate y) implements Shape {}
@interface Marker { Class<? extends Handler> value(); }
interface Repo extends CrudRepository<Entity, Long> {}
class Uses { Runnable r = new Runnable() { public void run() { Helper.go(); } }; }`);
    expect(facts.symbols.map((s) => [s.name, s.kind])).toEqual([
      ['Point', 'class'],
      ['Marker', 'interface'],
      ['Repo', 'interface'],
      ['Uses', 'class'],
    ]);
    expect(refs(facts, 'Point')).toEqual(['extends:Shape', 'type:Coordinate', 'type:NonNull']);
    expect(refs(facts, 'Marker')).toEqual(['type:Class', 'type:Handler']);
    expect(refs(facts, 'Repo')).toEqual(['extends:CrudRepository', 'extends:Entity', 'extends:Long']);
    expect(refs(facts, 'Uses')).toEqual(['reference:Helper', 'type:Runnable']);
  });

  it('a file in the default package has no javaPackage; module-info and package-info parse', async () => {
    expect((await parse('class A {}', 'A.java')).javaPackage).toBeUndefined();
    const info = await parse('@NonNullApi\npackage com.acme;\nimport org.springframework.lang.NonNullApi;\n', 'src/main/java/com/acme/package-info.java');
    expect(info.javaPackage).toBe('com.acme');
    expect(refs(info)).toEqual(['type:NonNullApi']);
  });

  it('comment and whitespace edits change no hash; a changed import changes the module hash only', async () => {
    const base = await parse(INVOICE);
    const reformatted = await parse(INVOICE.replace('/** An invoice. */', '// changed comment').replace(/\n {2}/g, '\n    '));
    expect(reformatted.moduleHash).toBe(base.moduleHash);
    expect(reformatted.symbols.map((s) => s.bodyHash)).toEqual(base.symbols.map((s) => s.bodyHash));
    const reimported = await parse(INVOICE.replace('com.acme.tax.Rate', 'com.acme.tax2.Rate'));
    expect(reimported.moduleHash).not.toBe(base.moduleHash);
    expect(reimported.symbols.map((s) => s.bodyHash)).toEqual(base.symbols.map((s) => s.bodyHash));
  });

  it('parses modern Java (sealed types, patterns, records in switches, text blocks, lambdas) without errors', async () => {
    const facts = await parse(`package a;
public sealed interface Shape permits Circle, Square {
  static String describe(Object o) {
    return switch (o) {
      case Circle c when c.r() > 0 -> "circle";
      case Square(Length side) -> "square " + side;
      default -> \"\"\"
        text block
        \"\"\";
    };
  }
  default void each(java.util.List<Item> items) { items.forEach(i -> Printer.print(i)); }
}`);
    expect(facts.parseErrors).toBe(0);
    expect(refs(facts, 'Shape')).toEqual(expect.arrayContaining(['type:Circle', 'type:Square', 'type:Length', 'type:Item', 'reference:Printer', 'type:java.util.List']));
  });

  it('counts parse errors instead of failing', async () => {
    const facts = await parse('package a; class A { void m( { }');
    expect(facts.parseErrors).toBeGreaterThan(0);
    expect(facts.failed).toBeUndefined();
  });
});

describe('typeName', () => {
  it('keeps a dotted name up to its first capitalized segment', () => {
    expect(typeName('com.acme.Money.ZERO')).toBe('com.acme.Money');
    expect(typeName('Outer.Inner')).toBe('Outer');
    expect(typeName('Ärger.x')).toBe('Ärger');
    expect(typeName('invoice.total')).toBeUndefined();
  });
});

describe('Java test files', () => {
  const adapter = new JavaAdapter();
  it('are what Surefire and Failsafe run by default, under a src/test/ root', () => {
    for (const name of ['InvoiceTest', 'InvoiceTests', 'TestInvoice', 'InvoiceTestCase', 'InvoiceIT', 'ITInvoice', 'InvoiceITCase']) {
      expect(adapter.isTestFile(`billing/src/test/java/com/acme/${name}.java`), name).toBe(true);
    }
    expect(adapter.isTestFile('src/test/java/InvoiceTest.java')).toBe(true);
  });

  it('helpers in test roots and test-named classes in main code are not', () => {
    expect(adapter.isTestFile('billing/src/test/java/com/acme/TestData.java')).toBe(true); // Test* is Surefire's
    expect(adapter.isTestFile('billing/src/test/java/com/acme/Fixtures.java')).toBe(false);
    expect(adapter.isTestFile('billing/src/main/java/com/acme/InvoiceTest.java')).toBe(false);
    expect(adapter.isTestFile('billing/src/test/resources/InvoiceTest.java.txt')).toBe(false);
  });
});

describe('Java stays off by default', () => {
  it('the default parser does not claim .java files until Java names can be linked', () => {
    expect(new ASTParser().supports('src/main/java/A.java')).toBeUndefined();
    expect(parser.supports('src/main/java/A.java')).toBe('java');
  });
});
