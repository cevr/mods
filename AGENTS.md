# OpenCode mods

Our harness work, ported onto OpenCode 2.x: the Prime Agent look, orchestration, the account pool, the code kernel.

This repository is PUBLIC: stage by exact path, keep tokens, account labels and run evidence out of it (`out/` and `media/` are ignored).

Before changing a mod, read `ARCHITECTURE.md`: every mod is an Effect program modeled like an alchemy-domain model and laid out like a Go service.

## Operations
- Use the stall watchdog's captures (`mods/stall`) to attribute a server stall instead of signalling the live process.
- Never move the warm source or restart the service by hand for an install: `bun run daily` by hand is the bootstrap, installs the checkout's HEAD commit as a tree build (never uncommitted edits; those run in `bun run verify:launch`), writes what no tree carries (`autoupdate: false`, the Prime theme and the window tab scope in cli.json only where it has none, the theme's file, the resident config; never a plugin entry) and restarts through the same handoff.

## The fork
- The fork follows upstream by merging upstream/dev into a branch off `prime-look` (never cherry-picks, so the next sync merges against shared history); branch `perf-upstream` merges it at `ec53c3b3cb` and adds the TUI's idle window for subagent transcripts (`notes/perf-many-sessions.md`, fix 3). Keep the fork's diff small and generic (hook points OpenCode lacks); the look itself belongs here.
- The fork's platform floor: since fork `c1e978ca` ("plugin-platform-host") a server plugin's Effect gets the host's `FileSystem`, `Path` and `ChildProcessSpawner` (`Plugin.Environment` in @opencode/plugin/effect), so our plugins never ship a platform implementation. Recurrence: when our plugins come to need a later fork commit, move `PLATFORM_FLOOR` forward to it in the unit that adds the first consumer, never back.
- The fork is the last resort; the goal is a fork with nothing in it. Before touching it, in this order: (1) do it in a plugin through what OpenCode already offers; (2) disable or hide the built-in (a tool, agent, command, keybind, permission or the TUI piece) through config or a plugin and register our own in its place; (3) only if neither works, add the smallest generic hook point to the fork (a slot, an event, an option), one upstream would take, and put the feature itself in a mod. A feature or behaviour change written into the fork needs a reason in its commit for why (1) to (3) could not work, and what would let it move out in its `scripts/fork-links.json` entry's `exit`.
- Each fork change has an upstream issue (anomalyco/opencode): open one (bug or feature template, plain words, a link to the fork commit, an offer of a PR) or comment on an existing one when the change lands, and list it in `scripts/fork-links.json` (`issues`; a fork commit to drop once an upstream PR merges goes in `drops`).
- Prefer upstream. When an upstream merge brings something that does what a fork change or a mod does (the same feature, hook or fix, even if done differently), take upstream's and drop ours, so the fork gets slimmer with each merge. Keep ours only where upstream's lacks something the owner relies on, and then re-apply just that difference on top of upstream's. Before dropping ours, tell the owner what changes for them (what they will see or do differently) in an `ask_user_async` question, working on the assumption that upstream's is taken; the merge report lists each dropped or slimmed fork change.
- After each land `scripts/post-land.ts` reports a fork-work to-do. The orchestrator acts on the to-do: a conflict, a red check or a held merge becomes a fork unit whose merge joins the next batch, whose one run checks and lands it; each prefer-upstream candidate (a fork commit whose added lines upstream's new commits also add, an upstream commit naming an issue linked in `scripts/fork-links.json`, a linked issue or PR now closed or merged) is an `ask_user_async` question before ours is dropped; a drop-marked fork commit now droppable is dropped in a fork unit and its entry there removed.

## Checks
- Verifying a mod as a user and an agent meet it (a verifier, a batch's receipt, "show me it works"): the `verify-opencode` skill, `.claude/skills/verify-opencode/SKILL.md`.
- Mark a new acceptance file that asserts an upper bound on a time, rate or CPU one at a time; one that only waits for events stays in the pool.
- Only `bun run gate` blocks a push.

## Specs
A unit needs a TLA+ spec when its design holds state that more than one actor changes in an order nobody controls: shared across processes or copies, kept across restarts, moved by timers, retries or a fault that begins and clears. Interleavings like these are what a verifier finds after hours of runs and a model checker finds in milliseconds.
- Shape: one variable per piece of state that matters, one action per step that is atomic in the code (a read then a write is two actions unless a lock makes it one), the faults as actions (a stop of each kind, a store that cannot be read, an append that fails), small bounds (2 or 3 of each). The invariant is the promise in the user's words, one per promise, named for it: "a pass never removes a tree whose root started a step" (`StepTreeKept`), not "the entry is fresh". Keep the faults' interleavings free: no timing guard in the model, so it asks whether the order of steps alone can break the promise.
- Teeth: a spec is proven useful by failing. Keep a configuration of the design as it was before a fix, or with the guard removed, with `\* expect: <Invariant> (why)` lines; `bun scripts/spec.ts` is green only while exactly those invariants break. A known fault on main is the same line in the spec's own configuration, and the unit that fixes it deletes the line.
- Conformance, the event-driven half: one kept scenario or law that already records the real system's events (journal lines, ledger commands, log lines) turns them into a trace and asserts `conformTo` (`tests/spec-trace.ts`) says `conforms`: the real run is a behaviour of the spec, so its invariants hold of that run's steps, and a step the model forbids (a doubled landing, a write lost at a stop, a reorder) fails it though the scenario's own asserts pass. `mods/orchestrate/process/journal.test.ts` is the example.
- The acceptance law of such a unit is the spec's check (green at its head, with its mutant red as expected) plus the conformance of one real trace.

## Running a scenario
`OPENCODE_DEV=<opencode checkout or workspace> OPENCODE_FLAGS=-full_codemode SCENARIO_OUT=out OPENCODE_DRIVE_MEDIA_DIR=$PWD/media bunx opencode-drive run scenarios/<name>.ts`

## Reference
- Prime Agent (MIT, Rust, ratatui): renders of its current UI and the design notes are the target for the look.
