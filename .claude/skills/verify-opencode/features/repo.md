# Repo tool

An agent reads an outside repository's or package's source through one direct tool, `repo` (a kernel cell's `tools.repo`), instead of cloning into a temp folder. `fetch` answers a directory in okra's one shared cache (`~/.cache/repo`), cloning a repository not cached yet and updating a cached unpinned one; `path` answers the same directory of a cached spec, or says it is not cached, and never reaches the network; `list`, `remove` and `clean` manage the cache. okra owns the cache and drops entries unused for 30 days at each fetch; the tool runs no clean of its own. A missing or old okra fails the call with `bun add -g @cvr/okra` in its words.

## Sub-features

- `repo-fetch`: `{ action: "fetch", spec }` answers the directory first, then the spec, how it got there, its ref and size, and that the cache is read-only.
- `repo-path`: `{ action: "path", spec }` answers the fetched directory, or `Not cached: <spec>.` with the fetch to run.
- `repo-manage`: `list`, `remove` and `clean` (`days` or `maxSize`, `dryRun`).
- `repo-missing`: with no okra the call fails `okra is not installed (…). Install it with \`bun add -g @cvr/okra\`.`

## How to get to it (user POV)

- The agent's `repo` call, direct, or a kernel cell's `tools.repo(...)`.

## Driving it with the world

- **Preconditions:** the repo plugin loaded on okra's memory store.
- **States:** default (a fetch, then a path of the same spec). Open, loading and refused are `n/a`; empty (a path miss) and error (no okra) are in `mods/repo/laws.ts` and `mods/repo/process/okra.test.ts`.
- **World suites:** `cmd/repo/repo.sim.test.ts`
- **Code:** `mods/repo/`, `cmd/repo/`

1. **Fetch.** Prompt `verify: call repo {"action":"fetch","spec":"cevr/okra"}`. The answer starts `/cache/repo/cevr/okra` and then `cevr/okra: fetched;`.
2. **Path.** Prompt `verify: call repo {"action":"path","spec":"cevr/okra"}`. The answer starts with the same directory.

## Driving it with real OpenCode

- **Real:** `mods/repo/process/okra.test.ts` (the Okra laws on the real okra binary, its HOME a scratch folder and GitHub rewritten to local fixture repositories: no network)

1. **Seed.** Run `bun run verify:seed $ROOT --plugins kernel,repo`, then `bun run verify:launch --root $ROOT --port $PORT`, and open the TUI under pilotty as the baseline says. okra's cache is the run's home's `.cache/repo`, never the owner's.
2. **Fetch from a cell.** Type `verify: call kernel {"code":"const f = await tools.repo({ action: 'fetch', spec: 'octocat/hello-world' }); const p = await tools.repo({ action: 'path', spec: 'octocat/hello-world' }); [f.split('\\n')[0], p.split('\\n')[0], (await tools.shell({ command: 'test -d ' + f.split('\\n')[0] + ' && echo exists' })).output]","description":"Fetch a repo and read its path"}` and press Enter. The turn ends `the last answered: [ "<home>/.cache/repo/octocat/hello-world", "<home>/.cache/repo/octocat/hello-world", "exists\n" ]`: the cell's fetch and path answer one directory, which exists. The fetch reaches GitHub.
3. **Proof.** After each step, run `pilotty snapshot -s verify-$PORT --format text > $EVIDENCE/repo/<step>.txt`.

## Gotchas

- The real fetch step needs network; the laws do not.
- Without pilotty, send the same prompt with the fork's `opencode run --server http://127.0.0.1:$PORT` from `$ROOT/work` (the seed's password in `OPENCODE_PASSWORD`); the cell's calls show in the session's messages.
- okra keeps its cache under `$HOME`: a server started with the owner's HOME writes the owner's cache.
