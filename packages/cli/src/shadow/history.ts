import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { toPosixPath, type ShadowRecord, type ShadowResult } from '@depwave/core';

export interface LoadedRecords {
  records: ShadowRecord[];
  /** JSON files found in a folder that aren't `depwave shadow --format json` output. */
  skipped: string[];
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.depwave']);

/**
 * Reads `depwave shadow --format json` outputs. A file named directly must be one; a folder is searched recursively
 * for `.json` files (CI artifact downloads put each in its own folder), and other JSON there is skipped.
 */
export function loadShadowRecords(inputs: readonly string[], cwd: string): LoadedRecords {
  const records: ShadowRecord[] = [];
  const skipped: string[] = [];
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
      const record = parseShadowRecord(readFileSync(file, 'utf8'), name);
      if (typeof record === 'string') skipped.push(name);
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
const STRING_LISTS = ['notRun', 'failed', 'caught', 'missed', 'unrecognized'] as const;
const NUMBERS = ['selected', 'ran', 'totalTests', 'unattributedFailures'] as const;

/** A record, or why the content isn't one. Checked field by field: a wrong shape must not count as evidence. */
export function parseShadowRecord(content: string, source: string): ShadowRecord | string {
  let data: unknown;
  try {
    data = JSON.parse(content.replace(/^﻿/, ''));
  } catch (error) {
    return `${source}: invalid JSON (${error instanceof Error ? error.message : String(error)})`;
  }
  const notRecord = `${source}: not a \`depwave shadow --format json\` output`;
  if (!isObject(data) || typeof data['base'] !== 'string' || typeof data['head'] !== 'string' || !isObject(data['shadow'])) return notRecord;
  const shadow = data['shadow'];
  if (typeof shadow['verdict'] !== 'string' || !VERDICTS.has(shadow['verdict']) || typeof shadow['runAll'] !== 'boolean' || typeof shadow['partial'] !== 'boolean') return `${notRecord} (bad verdict, runAll or partial)`;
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
  return {
    source,
    base: data['base'],
    head: data['head'],
    ...(typeof data['granularity'] === 'string' ? { granularity: data['granularity'] } : {}),
    shadow: shadow as unknown as ShadowResult,
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
