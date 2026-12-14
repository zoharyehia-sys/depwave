import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadShadowRecords, parseShadowRecord } from './history.js';

const shadow = {
  verdict: 'sound',
  runAll: false,
  basis: { selectionTested: true, complete: true },
  selected: 1,
  ran: 2,
  partial: false,
  totalTests: 2,
  notRun: [],
  failed: ['a.test.ts'],
  caught: ['a.test.ts'],
  missed: [],
  unrecognized: [],
  unattributedFailures: 0,
};
const output = (overrides: Record<string, unknown> = {}) => JSON.stringify({ base: 'b', head: 'h', granularity: 'symbol', shadow: { ...shadow, ...overrides } });

describe('parseShadowRecord', () => {
  it('reads `depwave shadow --format json` output, with or without basis', () => {
    expect(parseShadowRecord(output(), 'x.json')).toMatchObject({ source: 'x.json', base: 'b', head: 'h', granularity: 'symbol', shadow: { caught: ['a.test.ts'] } });
    expect(parseShadowRecord(`﻿${output({ basis: undefined })}`, 'old.json')).toMatchObject({ head: 'h' });
  });

  it('reads the older formats CI saved, conservatively: no `partial` means the run counts as incomplete', () => {
    // The two shapes found in this repository's CI artifacts from the first shadow releases.
    const first = { verdict: 'sound', runAll: true, selected: 30, ran: 30, failed: [], caught: [], missed: [], unrecognized: [], unattributedFailures: 0 };
    const second = { verdict: 'sound', runAll: false, selected: 4, ran: 32, partial: false, totalTests: 32, failed: [], caught: [], missed: [], unrecognized: [], unattributedFailures: 0 };
    const read = (shadow: object) => parseShadowRecord(JSON.stringify({ base: 'b', head: 'h', granularity: 'symbol', shadow }), 'old.json');
    expect(read(first)).toMatchObject({ shadow: { partial: true, notRun: [], totalTests: 0, basis: { selectionTested: false, complete: false } } });
    expect(read(second)).toMatchObject({ shadow: { partial: false, notRun: [], totalTests: 32, basis: { selectionTested: true, complete: true } } });
    expect(read({ ...second, partial: 'no' })).toMatch(/bad shadow\.partial/);
    expect(read({ ...second, totalTests: -1 })).toMatch(/shadow\.totalTests is not a count/);
  });

  it('keeps a basis the record states, rather than deriving one', () => {
    expect(parseShadowRecord(output({ partial: true, basis: { selectionTested: true, complete: true } }), 'x')).toMatchObject({ shadow: { basis: { complete: true } } });
  });

  it('reads its own format, keeps the writing version, and refuses a newer format loudly, even inside a folder', () => {
    const versioned = (format: unknown) => JSON.stringify({ format, depwave: '9.9.9', base: 'b', head: 'h', shadow });
    expect(parseShadowRecord(versioned(1), 'x.json')).toMatchObject({ depwave: '9.9.9', head: 'h' });
    expect(parseShadowRecord(versioned('1'), 'x.json')).toMatch(/bad format/);
    const dated = (committedAt: unknown) => JSON.stringify({ format: 1, base: 'b', head: 'h', committedAt, shadow });
    expect(parseShadowRecord(dated('2026-12-14T09:30:00+02:00'), 'x.json')).toMatchObject({ committedAt: '2026-12-14T09:30:00+02:00' });
    expect(parseShadowRecord(dated('yesterday'), 'x.json')).toMatch(/bad committedAt/);
    expect(parseShadowRecord(dated(42), 'x.json')).toMatch(/bad committedAt/);
    expect(() => parseShadowRecord(versioned(2), 'x.json')).toThrow('x.json: written by depwave 9.9.9 in record format 2; this depwave reads up to 1. Upgrade depwave to read it');
    const dir = mkdtempSync(join(tmpdir(), 'depwave-format-'));
    try {
      writeFileSync(join(dir, 'new.json'), versioned(2));
      expect(() => loadShadowRecords(['.'], dir)).toThrow(/new\.json: .*record format 2/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says why anything else is not a record: a wrong shape must never count as evidence', () => {
    expect(parseShadowRecord('{', 'x.json')).toMatch(/^x\.json: invalid JSON/);
    expect(parseShadowRecord('{"name":"pkg"}', 'package.json')).toBe('package.json: not a `depwave shadow --format json` output');
    expect(parseShadowRecord(output({ verdict: 'great' }), 'x')).toMatch(/bad verdict/);
    expect(parseShadowRecord(output({ caught: undefined }), 'x')).toMatch(/shadow\.caught is not a list of paths/);
    expect(parseShadowRecord(output({ missed: 'a.test.ts' }), 'x')).toMatch(/shadow\.missed is not a list of paths/);
    expect(parseShadowRecord(output({ selected: -1 }), 'x')).toMatch(/shadow\.selected is not a count/);
    expect(parseShadowRecord(output({ basis: { selectionTested: 'yes' } }), 'x')).toMatch(/bad shadow\.basis/);
    expect(parseShadowRecord(output({ diagnoses: [{ path: 'a.test.ts', kind: 'guess' }] }), 'x')).toMatch(/bad shadow\.diagnoses/);
    expect(parseShadowRecord(output({ diagnoses: [{ path: 'a.test.ts', kind: 'narrowed' }] }), 'x')).toMatchObject({ head: 'h' });
    expect(parseShadowRecord(output({ time: { totalMs: 10, selectedMs: 'x', files: 1, unmeasured: 0 } }), 'x')).toMatch(/bad shadow\.time/);
    expect(parseShadowRecord(output({ time: { totalMs: 10, selectedMs: 2, files: 1, unmeasured: 0 } }), 'x')).toMatchObject({ shadow: { time: { selectedMs: 2 } } });
  });
});

describe('loadShadowRecords', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'depwave-history-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('searches folders recursively (one artifact folder per build), skipping other JSON and node_modules', () => {
    for (const build of ['build-1', 'build-2']) {
      mkdirSync(join(dir, 'shadow', build), { recursive: true });
      writeFileSync(join(dir, 'shadow', build, 'depwave-shadow.json'), output());
    }
    writeFileSync(join(dir, 'shadow', 'package.json'), '{"name":"x"}');
    mkdirSync(join(dir, 'shadow', 'build-0'));
    writeFileSync(join(dir, 'shadow', 'build-0', 'depwave-shadow.json'), ''); // CI saved the output of a shadow run that failed
    mkdirSync(join(dir, 'shadow', 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(dir, 'shadow', 'node_modules', 'pkg', 'r.json'), output());
    writeFileSync(join(dir, 'shadow', 'notes.txt'), 'not json');

    const { records, skipped } = loadShadowRecords(['shadow'], dir);
    expect(records.map((r) => r.source)).toEqual(['shadow/build-1/depwave-shadow.json', 'shadow/build-2/depwave-shadow.json']);
    expect(skipped).toEqual([
      { path: 'shadow/build-0/depwave-shadow.json', reason: 'empty' },
      { path: 'shadow/package.json', reason: 'other' },
    ]);
  });

  it('a file named directly must be a record; a missing path is an error', () => {
    writeFileSync(join(dir, 'package.json'), '{"name":"x"}');
    expect(() => loadShadowRecords(['package.json'], dir)).toThrow(/package\.json: not a `depwave shadow --format json` output/);
    expect(() => loadShadowRecords(['missing'], dir)).toThrow(/missing: not found/);
  });
});
