import { isAbsolute, sep } from 'node:path';

/**
 * Whether a `path.relative(root, x)` result names something inside `root`. Only a leading `..` segment leaves it:
 * `..tests/a.test.ts` is a folder named `..tests`, not a parent.
 */
export const isInsideRoot = (rel: string): boolean =>
  rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
