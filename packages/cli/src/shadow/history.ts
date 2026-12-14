import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { SHADOW_RECORD_FORMAT, toPosixPath, type ShadowRecord, type ShadowResult } from '@depwave/core';

export interface SkippedFile {
  path: string;
  /** empty: a 0-byte file, typically CI saving the output of a `depwave shadow` that failed. other: any other JSON. */
  reason: 'empty' | 'other';
}

export interface LoadedRecords {
  records: ShadowRecord[];
  /** JSON files found in a folder that aren't `depwave shadow --format json` output. */
  skipped: SkippedFile[];
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.depwave']);

/**
 * Reads `depwave shadow --format json` outputs. A file named directly must be one; a folder is searched recursively
 * for `.json` files (CI artifact downloads put each in its own folder), and other JSON there is skipped.
 */
export function loadShadowRecords(inputs: readonly string[], cwd: string): LoadedRecords {
  const records: ShadowRecord[] = [];
  const skipped: SkippedFile[] = [];
  for (const input of inputs) {
    const path = resolve(cwd, input);
    let isDir: boolean;
    try {
      isDir = statSync(path).isDirectory();
    } catch {
      throw new Error(`${input}: not found (looked for ${path})`);
    }
    if (!isDir) {
      const record = parseShadowRecord(readFileSync(path, 'utf8'), input);
      if (typeof record === 'string') throw new Error(record);
      records.push(record);
      continue;
    }
    for (const file of jsonFiles(path)) {
      const name = toPosixPath(relative(cwd, file)) || file;
      const content = readFileSync(file, 'utf8');
      const record = parseShadowRecord(content, name);
      if (typeof record === 'string') skipped.push({ path: name, reason: content.trim() === '' ? 'empty' : 'other' });
      else records.push(record);
    }
  }
  return { records, skipped };
}

function jsonFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) found.push(...jsonFiles(path));
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      found.push(path);
    }
  }
  return found;
}

const DIAGNOSIS_KINDS = new Set<string>(['unrecognized', 'narrowed', 'unresolved', 'no-path']);
const VERDICTS = new Set<string>(['sound', 'missed', 'inconclusive']);
const STRING_LISTS = ['failed', 'caught', 'missed', 'unrecognized'] as const;
const NUMBERS = ['selected', 'ran', 'unattributedFailures'] as const;

/**
 * A record, or why the content isn't one. Checked field by field: a wrong shape must not count as evidence.
 *
 * Older depwave versions wrote fewer fields, and their records still count, read conservatively: without `partial`
 * (the first shadow releases) nothing shows that every test file had a result, so the run counts as incomplete;
 * without `notRun`, a run that says it wasn't partial had none; without `totalTests`, it's left out of the reduction
 * average and isn't used as evidence that a test passed. `basis` is filled in, so nothing downstream guesses again.
 *
 * Throws for a record in a newer format than this depwave reads: that is evidence, and it must not be skipped as
 * "not a record".
 */
export function parseShadowRecord(content: string, source: string): ShadowRecord | string {
  let data: unknown;
  try {
    data = JSON.parse(content.replace(/^﻿/, ''));
  } catch (error) {
    return `${source}: invalid JSON (${error instanceof Error ? error.message : String(error)})`;
  }
  const notRecord = `${source}: not a \`depwave shadow --format json\` output`;
  if (!isObject(data) || typeof data['base'] !== 'string' || typeof data['head'] !== 'string' || !isObject(data['shadow'])) return notRecord;
  const format = data['format'];
  if (format !== undefined && !(Number.isInteger(format) && (format as number) >= 1)) return `${notRecord} (bad format)`;
  if (typeof format === 'number' && format > SHADOW_RECORD_FORMAT) {
    const by = typeof data['depwave'] === 'string' ? ` by depwave ${data['depwave']}` : '';
    // Thrown, not returned: a folder search skips what isn't a record, and evidence must never be skipped quietly.
    throw new Error(`${source}: written${by} in record format ${format}; this depwave reads up to ${SHADOW_RECORD_FORMAT}. Upgrade depwave to read it`);
  }
  const committedAt = data['committedAt'];
  if (committedAt !== undefined && !(typeof committedAt === 'string' && !Number.isNaN(Date.parse(committedAt)))) return `${notRecord} (bad committedAt)`;
  const shadow = data['shadow'];
  if (typeof shadow['verdict'] !== 'string' || !VERDICTS.has(shadow['verdict']) || typeof shadow['runAll'] !== 'boolean') return `${notRecord} (bad verdict or runAll)`;
  const partial = shadow['partial'];
  if (partial !== undefined && typeof partial !== 'boolean') return `${notRecord} (bad shadow.partial)`;
  const notRun = shadow['notRun'] ?? [];
  if (!Array.isArray(notRun) || !notRun.every((p) => typeof p === 'string')) return `${notRecord} (shadow.notRun is not a list of paths)`;
  const totalTests = shadow['totalTests'] ?? 0;
  if (typeof totalTests !== 'number' || !Number.isFinite(totalTests) || totalTests < 0) return `${notRecord} (shadow.totalTests is not a count)`;
  for (const key of STRING_LISTS) {
    const list = shadow[key];
    if (!Array.isArray(list) || !list.every((p) => typeof p === 'string')) return `${notRecord} (shadow.${key} is not a list of paths)`;
  }
  for (const key of NUMBERS) {
    const n = shadow[key];
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return `${notRecord} (shadow.${key} is not a count)`;
  }
  const basis = shadow['basis'];
  if (basis !== undefined && !(isObject(basis) && typeof basis['selectionTested'] === 'boolean' && typeof basis['complete'] === 'boolean')) {
    return `${notRecord} (bad shadow.basis)`;
  }
  const diagnoses = shadow['diagnoses'];
  if (diagnoses !== undefined && !(Array.isArray(diagnoses) && diagnoses.every((d) => isObject(d) && typeof d['path'] === 'string' && DIAGNOSIS_KINDS.has(d['kind'] as string)))) {
    return `${notRecord} (bad shadow.diagnoses)`;
  }
  const time = shadow['time'];
  const isCount = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (time !== undefined && !(isObject(time) && ['totalMs', 'selectedMs', 'files', 'unmeasured'].every((k) => isCount(time[k])))) {
    return `${notRecord} (bad shadow.time)`;
  }
  const runAll = shadow['runAll'];
  const complete = partial === false && shadow['unattributedFailures'] === 0;
  return {
    source,
    base: data['base'],
    head: data['head'],
    ...(typeof data['granularity'] === 'string' ? { granularity: data['granularity'] } : {}),
    ...(typeof data['depwave'] === 'string' ? { depwave: data['depwave'] } : {}),
    ...(typeof committedAt === 'string' ? { committedAt } : {}),
    shadow: {
      ...(shadow as unknown as ShadowResult),
      partial: partial ?? true,
      notRun: notRun as string[],
      totalTests,
      basis: (basis as ShadowResult['basis'] | undefined) ?? { selectionTested: !runAll, complete },
    },
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
