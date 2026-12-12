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

  it('says why anything else is not a record: a wrong shape must never count as evidence', () => {
    expect(parseShadowRecord('{', 'x.json')).toMatch(/^x\.json: invalid JSON/);
    expect(parseShadowRecord('{"name":"pkg"}', 'package.json')).toBe('package.json: not a `depwave shadow --format json` output');
    expect(parseShadowRecord(output({ verdict: 'great' }), 'x')).toMatch(/bad verdict/);
    expect(parseShadowRecord(output({ missed: 'a.test.ts' }), 'x')).toMatch(/shadow\.missed is not a list of paths/);
    expect(parseShadowRecord(output({ selected: -1 }), 'x')).toMatch(/shadow\.selected is not a count/);
    expect(parseShadowRecord(output({ basis: { selectionTested: 'yes' } }), 'x')).toMatch(/bad shadow\.basis/);
    expect(parseShadowRecord(output({ diagnoses: [{ path: 'a.test.ts', kind: 'guess' }] }), 'x')).toMatch(/bad shadow\.diagnoses/);
    expect(parseShadowRecord(output({ diagnoses: [{ path: 'a.test.ts', kind: 'narrowed' }] }), 'x')).toMatchObject({ head: 'h' });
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
    mkdirSync(join(dir, 'shadow', 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(dir, 'shadow', 'node_modules', 'pkg', 'r.json'), output());
    writeFileSync(join(dir, 'shadow', 'notes.txt'), 'not json');

    const { records, skipped } = loadShadowRecords(['shadow'], dir);
    expect(records.map((r) => r.source)).toEqual(['shadow/build-1/depwave-shadow.json', 'shadow/build-2/depwave-shadow.json']);
    expect(skipped).toEqual(['shadow/package.json']);
  });

  it('a file named directly must be a record; a missing path is an error', () => {
    writeFileSync(join(dir, 'package.json'), '{"name":"x"}');
    expect(() => loadShadowRecords(['package.json'], dir)).toThrow(/package\.json: not a `depwave shadow --format json` output/);
    expect(() => loadShadowRecords(['missing'], dir)).toThrow(/missing: not found/);
  });
});
