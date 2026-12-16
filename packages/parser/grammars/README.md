# Tree-sitter grammars

Copied unchanged from the grammars' npm packages. The packages aren't dependencies: they add megabytes and an install
script for one file each.

| File | From | License | SHA-256 |
|---|---|---|---|
| `tree-sitter-typescript.wasm` | [`tree-sitter-typescript`](https://www.npmjs.com/package/tree-sitter-typescript) 0.23.2 | MIT, [LICENSE](LICENSE) | `778025db5a8be0e70f8ccc3671e486dfeddd048c25d9e8a70c26de2e1bf6f97d` |
| `tree-sitter-tsx.wasm` | [`tree-sitter-typescript`](https://www.npmjs.com/package/tree-sitter-typescript) 0.23.2 | MIT, [LICENSE](LICENSE) | `79e5da75ea62855a0cd67177685f0164eac87d5f630b3cbe1e0a099751ad30f8` |
| `tree-sitter-java.wasm` | [`tree-sitter-java`](https://www.npmjs.com/package/tree-sitter-java) 0.23.5 | MIT, [LICENSE-tree-sitter-java](LICENSE-tree-sitter-java) | `4fdeac4ca6ca089f06c6f7e562abcac1733cd465728cc7031ebb73c2019122c4` |

A test checks every `.wasm` file here against this table.

To update: `npm pack <package>@<version>`, copy the `.wasm` file and the license from the tarball, update this page,
and bump `PARSER_VERSION`, because cached facts came from the old grammar.
