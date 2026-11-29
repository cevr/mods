# OpenCode mods verification map

The maintained source for verifying what our mods do for a user and an agent. Read this index before driving, then use the matching feature file as the recipe. `bun run verify:drive` reads the files' `World suites`, `Real` and `Code` lines (`scripts/verify-map.ts`), and the docs guard (`scripts/verify-docs.test.ts`) holds every path and command they name to the tree.

## Baseline

- **The world**: nothing to seed. A suite makes its world (`World.make({ seed, script })`), loads the plugins from `sim/plugins.ts` and drives sessions by prompts; the verify model (`worldScript`, `sim/verify-world.ts`) does what a prompt's `verify:` lines say.
- **Real OpenCode**: `bun run verify:seed $ROOT` makes a scratch root (a git work repo with `AGENTS.md` and `notes.txt`, a home, a config dir, an owner-only secret) loading the default plugins; `bun run verify:launch --root $ROOT --port $PORT` serves it on `http://127.0.0.1:$PORT` on the verify model; `bun run verify:doctor --root $ROOT` passes before the first drive. Never the owner's service port or his TUIs.
- Each real run makes its own pilotty session, `pilotty spawn --name verify-$PORT bun run verify:tui --root $ROOT`, and kills it at cleanup. Every step is `pilotty type -s verify-$PORT '<prompt>'` then `pilotty key -s verify-$PORT Enter`, or a `pilotty key`; recipes below show the prompt or the key. `$EVIDENCE` is the drive's evidence dir (`out/verify/<head>/` by default). Nothing here plays sound or opens a browser.

## Proof and skip reporting

- A world journey's proof is its run in `drive.json`: the suite, its exit, its fixed and fresh seeds, its log. A failing seed is reported with its replay line.
- A real journey records `pilotty snapshot -s verify-$PORT --format text > $EVIDENCE/<feature>/<step>.txt` after each step, and `server.log` at the end.
- A write is proved by a second view: the plugin's RPC, a reload (`world.restart`), or a reopened session.
- An unreachable entry point is reported with the command tried and the unmet precondition. It never counts as verified through another path.
- A sub-feature marked `(real only)` has no world journey and no source launch that proves it: its proof is the compiled build its line names, run by the verifier that owns the scratch build. A drive reports it unverified with that check named, never as verified by a suite.

## Entry contract

Each feature file has an H1, one paragraph of user-visible behavior, then exactly these H2s in order:

1. `Sub-features`: short ids, one line each.
2. `How to get to it (user POV)`: every entry point a user or an agent has.
3. `Driving it with the world`: opens with these lines, then labeled steps that pair an action, the exact prompt or code and the observable result.
   - **Preconditions:** the state the steps need beyond the baseline.
   - **States:** which of default, open, loading, empty, refused and error the steps exercise; mark the rest `n/a`.
   - **World suites:** the `*.sim.test.ts(x)` files `verify:drive --feature <id>` runs, or `none yet` with why. The list must hold every such suite under one of the feature's own `Code` folders, `sim/` aside, so a change there never lands on a receipt that skipped a suite covering it; the docs guard fails on a missing one. When you add a suite under a feature's code, list it here.
   - **Code:** the path prefixes whose change makes the feature due under `--changed`.
4. `Driving it with real OpenCode`: opens with **Real:** (the acceptance tests and scenarios `--real` runs), then the pilotty steps.
5. `Gotchas`: traps that waste or invalidate a run.

Name user paths, tool calls, keys, commands and observable words. Keep source seams out.

## Needs no drive

`verify:drive --changed` reports each changed source file no feature's `Code` covers as unreachable. These need no drive, and it sets them aside:

- **No drive:** `scripts/`, `formal/`, `lint/`, `tests/accept-clock.test.ts`, `testbeds/gamut/`, `tests/gamut.test.ts`, `tests/gamut-owner.test.ts`, `testbeds/reaper/`, `tests/reaper.test.ts`, `tests/reaper/`

- `scripts/`: the repository's own tooling (the gate, the acceptance runner, this drive, receipts, the fork's link, the daily build). No user or agent meets it in a session; the gate runs its tests. A script that makes what a mod serves is in that feature's `Code` instead (`scripts/agents.ts`, the role agents, in orchestrate's).
- `formal/`: the formal models and their trace replays, checked by their own tests in the gate. They model a mod; the mod's code is in its feature's `Code`.
- `lint/`: the oxlint rules the gate runs over the tree. No session reaches them.
- `tests/accept-clock.test.ts`: the acceptance runner's own clock bounds (`scripts/accept.ts`'s lock between land and deep runs), timed one at a time. It checks tooling under `scripts/`, not a mod.
- `testbeds/gamut/`, `tests/gamut.test.ts`, `tests/gamut-owner.test.ts`: gamut, the testbed that drives a real OpenCode TUI on a pty (`bun run gamut up`, `send`, `read`, `down`), its terminal host, its scripted sim model and its owner watch, with their tests. It is a driver of OpenCode for checks, not a mod: no session meets it, and its tests boot it end to end.
- `testbeds/reaper/`, `tests/reaper.test.ts`, `tests/reaper/`: the reaper every test process that spawns through `tests/owned.ts` or starts a service (`tests/service.ts`) runs, which stops what the test started once the test process is gone, however it went. Test tooling, not a mod: no session meets it; its test kills a runner and finds nothing left.

## Features

- [Orchestrate's machine and the land](orchestrate.md): role starts, the batch machine's refusals, the land of a batch.
- [Commitment reasons](commitment-reasons.md): a follow-up's, a deferral's and a decision's reason as checked data: invariants, dependencies, receipts.
- [Nothing is hard, in the role prompts](nothing-is-hard-rule.md): the owner's standing rule in each role's and the worker's prompt, the unchanged refusal rule.
- [Account pool](pool.md): the login each request goes out on, failover on a refused login, resets.
- [Session mail](mail.md): `sessions` and `message`, a woken idle receiver, a steer into a running one, paired hosts.
- [Wake latch](wake-latch.md): a subagent start held as a latch, `wake_list`, the reopen.
- [Durable job events](durable-job-events.md): a job's end reaches its session once, from the runner's call, the start or the sweep; `park`, no polling.
- [Host check leases](host-check-leases.md): one queue and launcher boundary for heavy checks, with scoped ownership and current host supply.
- [Host resource ownership](host-resource-ownership.md): one durable holder frontier for bound executions, adopted owners, shared caches and observations.
- [Work](work.md): the `work` tool and its alias `rift`: create, list, remove and land a workspace, with no worktree tools.
- [Guard](guard.md): refused destructive commands, a subagent's long sleep, every command spawned as written.
- [Queue](queue.md): the agent's live queue, the tool, the RPC, the sidebar.
- [Prime's panel](prime-panel.md): the dock's tabs under the composer, inline, and its caret.
- [Prime's reply emphasis](prime-emphasis.md): `[[Word]]` chips and the queue's labels in a reply.
- [Escape and waiting prompts](escape.md): Escape, Up and Ctrl+Enter on a busy session, prompts queued behind a turn.
- [Kernel](kernel.md): the persistent TypeScript kernel, its tool calls, calls in parallel.
- [Prompt cache](cache.md): a turn's priced miss row and its cause, the compaction's row, the sidebar sum, the keepalive.
- [Rex panes](rex.md): `rex-show` in a showcase pane beside the caller's, the pane a subagent's shell names.
- [Service restart and background shells](service-restart.md): a background shell across `service restart`, a signal stop and a systemd scope stop, with the Linux leg on the installed build.
- [Model at the next compaction](model-next.md): `/model-next`, the picker's `at next compaction`, the tray line, the apply at a compaction or an expired cache's wake.
- [Child lifecycle](settle-child-attempts.md): held and continuing children, typed diagnostics, settlement, and rebuilt kernel handles.
