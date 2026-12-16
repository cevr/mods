# Test runtime inputs

A land's merge check (`scripts/merge-check.ts`) selects a test by its imports (`bun test --changed=<base>`), by what it loads by path (`loadReach` in `scripts/reach.ts`: files its code names, plugin folders it loads) and by its package (every test of a package that depends on a changed one). A test that reads repository files by path, not by import, says so on a comment line, with globs from the repository's root:

- `// @reads <glob> …`: the files it reads; the merge check runs it when a changed path matches one. Keep the list narrow: name the files or the smallest glob.
- `// @reads-indirect <glob> …`: the scope of an opaque operation (a subprocess, a walk); read like `@reads`.
- `// @reads all`: the scope is not known. The test runs in every land's merge check, whatever changed: declare a narrow scope where one is known.
- `// @reads-reason <kind> at <file>: <operation>`: why a test declares `all`.

Wrap a computed path in `matchingInput("<glob>", file)` (`tests/read-path.ts`): it refuses a path outside the declared glob or outside the checkout.

The acceptance runner (`scripts/accept.ts`) keys its ledger on the same declarations (`scripts/reach.ts`), with the observed reads in `scripts/test-impact-observations.json`.
