import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const dir = new URL('../grammars/', import.meta.url);

describe('vendored grammars', () => {
  it('every .wasm file matches the SHA-256 its README records, and has its license next to it', () => {
    const readme = readFileSync(new URL('README.md', dir), 'utf8');
    const files = readdirSync(dir).filter((f) => f.endsWith('.wasm')).sort();
    expect(files).toEqual(['tree-sitter-java.wasm', 'tree-sitter-tsx.wasm', 'tree-sitter-typescript.wasm']);
    for (const file of files) {
      const row = readme.split('\n').find((line) => line.startsWith(`| \`${file}\``));
      expect(row, `${file} has no row in grammars/README.md`).toBeDefined();
      const sha = createHash('sha256').update(readFileSync(new URL(file, dir))).digest('hex');
      expect(row, file).toContain(sha);
      const license = /\]\(([^)]+)\)/.exec(row!.split('|')[3]!)?.[1];
      expect(readFileSync(new URL(license!, dir), 'utf8'), `${file} license`).toMatch(/MIT License|Permission is hereby granted/);
    }
  });
});
