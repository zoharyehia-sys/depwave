import { LANGUAGE_EXTENSIONS } from '@depwave/core';
import type { Tree } from 'web-tree-sitter';
import type { GrammarId, TreeSitterLanguageAdapter } from '../../treeSitter.js';
import type { ExtractedFacts } from '../typescript/extract.js';
import { extractJavaFacts } from './extract.js';

/** What Maven Surefire and Failsafe run by default: `Test*`, `*Test`, `*Tests`, `*TestCase`, `IT*`, `*IT`, `*ITCase`. */
const TEST_CLASS = /^(Test\w*|\w*Tests?|\w*TestCase|IT\w*|\w*IT|\w*ITCase)\.java$/;

/**
 * Java, parsed whole-file (docs/design/java.md). A test is a file under a `src/test/` source root whose name Surefire or
 * Failsafe runs by default; other files there are helpers. Maven poms can change both, which the workspace reads later.
 */
export class JavaAdapter implements TreeSitterLanguageAdapter {
  readonly id = 'java' as const;
  readonly extensions = LANGUAGE_EXTENSIONS.java;
  readonly grammar: GrammarId = 'java';

  extractFacts(tree: Tree, source: string, path: string): ExtractedFacts {
    return extractJavaFacts(tree.rootNode, source, path);
  }

  isTestFile(path: string): boolean {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return (path.startsWith('src/test/') || path.includes('/src/test/')) && TEST_CLASS.test(name);
  }
}
