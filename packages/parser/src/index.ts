export { ASTParser, PARSER_VERSION } from './ASTParser.js';
export { createDefaultRegistry, LanguageRegistry } from './LanguageRegistry.js';
export { JavaAdapter } from './languages/java/JavaAdapter.js';
export { TypeScriptAdapter } from './languages/typescript/TypeScriptAdapter.js';
export { loadTreeSitter, type GrammarId, type TreeSitterLanguageAdapter } from './treeSitter.js';
