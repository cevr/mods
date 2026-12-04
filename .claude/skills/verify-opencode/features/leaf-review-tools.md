# Leaf review tools

An agent asks the owner to review a plan or a diff in Leaf with `leaf_review_plan({ path, revises? })` or `leaf_review_changes({ source?, revises? })`. The tool answers at once with an acknowledgment, never a verdict: `Leaf review lr_… (plan, round 1) is recorded. This is an acknowledgment, not a verdict.` and the command that opens it in a terminal on this host (`bun …/cmd/leaf/open.ts lr_… g…`: the review and the generation staged for it); the session ends its turn or works on. When the owner sends a verdict in Leaf, it arrives in the asking session as one message, `Leaf review lr_… · approved` (or `approved with notes`, `changes requested`) with Leaf's notes verbatim, which wakes the session. A close, a Leaf that ended with no result, an invalid result or an expiry (seven days) arrives as `· closed without verdict`, `· unavailable` or `· expired` and says it is not a verdict. A subagent is refused before anything is read. The plugin is in the daily plugin set (`mods/update/trees.ts` `SERVER_PLUGINS`); until Rex placement lands, the owner opens a review by running the acknowledgment's command in a terminal.

## Sub-features

- `leaf-plan`: a Markdown plan inside the session's worktree is snapshotted and acknowledged at once.
- `leaf-changes`: a diff (`{"kind":"working"}`, `staged`, `branch`, `range` or `patch`) is snapshotted under the label it names; it must parse as a unified diff (a `.patch` of plain text is `invalid_source`); untracked files are in none.
- `leaf-verdict`: the verdict reaches the asking session once, as a message that wakes it, Leaf's text verbatim.
- `leaf-no-verdict`: a close, an unavailable Leaf, an invalid result or an expiry says no verdict.
- `leaf-revise`: `revises` continues a series: the next round for changed bytes; the same bytes, another session, a pending or stale review is a conflict.
- `leaf-refused`: a subagent, an absent Leaf, an empty diff, a path outside the worktree or a failed write is refused with its code.
- `leaf-launcher`: the command opens its review's generation once; an old copy, a command for a replaced generation, staged bytes that changed, an expired or an answered review does not open Leaf. When a window's generation is replaced while it is open, the terminal says its answer was not delivered.
- `leaf-binding`: a verdict answers only the staging it was opened on: Leaf's result goes to that generation's own folder, and it is delivered only while the descriptor and the staged bytes still match the record; bytes changed under the review end it `unavailable` (a stale verdict), never approved.
- `leaf-outage`: a result written while the server is down reaches its session once after it is up, once a client asks the server for any location (another directory than the project does); the spool is the user's (`$XDG_STATE_HOME/opencode/leaf-review`), so another HOME never sees it.
- `leaf-replay`: a call retried with its own ids replays its answer. A never-accepted request is refused at ten minutes even if nothing was written to the spool and the reconciler has not run. An accepted receipt still replays while its record is kept; the terminal command observes its own seven-day expiry.
- `leaf-archived`: a verdict for an archived session retires undelivered (as archived, apart from deleted).
- `leaf-retention`: an ended earlier round is pruned a week on, the newest of a series thirty days on with its series; each prune leaves the call a tombstone for ninety days. A retry replays its answer while the record is kept; after, it is refused `conflict` while its series lives, and is a new first round once the series is forgotten too, in every retry order, under a new review id: the old id then names nothing, and a `revises` of it is refused as forgotten (README, "What a retry of a call gets", "Identities"). A window still open on a pruned review never answers the new one. Ids never repeat whatever is lost of the store, wherever the clock is set, across restarts; a tombstone is swept only by a conditional write, so a retry racing the sweep keeps its one review; of two or three revisions racing the prune of their series at most one is ever acknowledged, and it keeps its series and files; a pruned series' head stays closed for good, so no version restarts (`cmd/leaf/races.test.ts`; README "No version is reused"). The reconciler takes its next deadline from durable rows, not files, with an idle backstop for wall shifts and other processes.

## How to get to it (user POV)

- The agent's `leaf_review_plan` and `leaf_review_changes` tools, direct, in a root session.
- The owner runs the command the acknowledgment names in a terminal on the same host, and reviews in Leaf (`a`, `S`, `r`, `q`).
- The session's transcript shows the verdict as a notice row, `Leaf review lr_… · <outcome>`.
- A scratch server loads it with `bun run verify:seed $ROOT --plugins leaf`.

## Driving it with the world

- **Preconditions:** one or two root sessions in one location; the machine in memory (`cmd/leaf/drive.ts`) holds the plan files, the diffs and whether Leaf is there.
- **States:** default (acknowledged, then a verdict), refused (subagent, no Leaf, empty diff, failed write, conflict), error (Leaf ended with no result, an invalid result). Open, loading and empty are `n/a`.
- **World suites:** `cmd/leaf/review.sim.test.ts`, `cmd/leaf/replay.sim.test.ts`, `cmd/leaf/retention.sim.test.ts`, `cmd/leaf/lifecycle.sim.test.ts`, `cmd/leaf/retry-orders.sim.test.ts`, `cmd/leaf/drive.sim.test.ts`, `cmd/leaf/deadlines.sim.test.ts`, `cmd/leaf/stale-verdict.sim.test.ts`, `cmd/leaf/locations.sim.test.ts`, `cmd/leaf/orphans.sim.test.ts`, `cmd/leaf/lifecycle-restarts.sim.test.ts`
- **Code:** `mods/leaf/`, `cmd/leaf/`, `sim/`, `scenarios/leaf-review.ts`, `scenarios/leaf-review-restart.ts`, `tests/leaf-review/`
- **Regression:** `mods/leaf/*.test.ts`, `mods/leaf/filestore/spool.test.ts`, `mods/leaf/process/*.test.ts`, `cmd/leaf/server.test.ts`, `cmd/leaf/races.test.ts`, `cmd/leaf/open.test.ts`, `cmd/leaf/spool-links.test.ts`, `cmd/leaf/delivery.accept.test.ts`.

1. **Plan, then verdict.** The session prompts `plan notes.md`: the answer says `is recorded. This is an acknowledgment, not a verdict.` Leaf writes approve-with-notes; after the reconciler's interval the session holds one message `Leaf review lr_… · approved with notes`, metadata `kind: "leaf-review"`, Leaf's text at its end.
2. **Refusals.** A subagent's call answers `subagent`; with no Leaf `unavailable`; a working diff with nothing in it `empty`; a storage write that dies `storage`, and nothing is staged.
3. **Outage.** The world goes down, Leaf writes its result, the world comes up and reloads: one message, in the asking session.
. **Archive.** Archive the asking session (`world.archive`), then Leaf writes a verdict: no message anywhere; the record says retired, archived.
. **Late window.** Submit, let it expire and be pruned (`world.advance`), retry the same call with changed bytes, then the oldest open window answers (`leafWrites`): only the expiry notice; the write is in `m.strays`.
## Driving it with real OpenCode

- **Real:** `tests/leaf-review.test.ts` (the plan journey, and a changes journey across a server restart that a client then opens at another directory, whose scenario needs a file database and runs only through this test)

1. **Seed.** `bun run verify:seed $ROOT --plugins leaf`, then launch and open the TUI as the baseline says. Put a plan in the work repo: `printf '# Plan\n\n1. Do it.\n' > $ROOT/work/notes.md`.
2. **Ask.** Type `verify: call leaf_review_plan {"path":"notes.md"}`, Enter. Wait for `This is an acknowledgment, not a verdict.` The session idles; the answer names the command.
3. **Review.** In a terminal of your own (never an agent's pane), run the named command with `tests/leaf-review/fake-leaf.sh` (or the real Leaf) as the seeded `leaf`, and send a verdict. Until the launcher's plain-Bun entry lands (plugin-platform-cli) the command does not run on its own: drive this step through `tests/leaf-review.test.ts`, which runs the launcher in-process.
4. **Verdict.** Wait for `Leaf review lr_` in the transcript: one notice row with the outcome; the session wakes.

## Gotchas

- The command opens its review once: a second run answers `already opened` or `already has a result` and exits 3. Stage a new review to drive again. A command whose generation is not the descriptor's answers `this command is for an earlier submission` and exits 3.
- The plugin reads Leaf at an absolute path that answers `leaf 0.18.x`; any other version is `unavailable`.
- The launcher is a plain-Bun command (`mods/update/trees.ts` COMMANDS, probed from a no-links tree by `tests/cli-tree.test.ts`); the real tests run it as its own process, `bun cmd/leaf/open.ts <id> <generation>`.
- Rex placement is not this feature: every acknowledgment is `manual` with reason `no_rex`.
- The plugin runs in a location only while the fork has that location loaded, and the fork loads one on a client's first request naming it (`packages/server/src/location.ts:82` gets it from `LocationServiceMap`, whose entries build on first use: `packages/core/src/location-services.ts:22`). After a server restart a verdict written meanwhile arrives once a client asks for any location: a TUI opened in any directory, a prompt in any session, or a location call such as the plugin, agent or model list; reading a session (`session.get`, `session.context`) loads none. Measured: no letter in the three seconds after a restart with no such request, the letter once a client listed plugins at another directory. A location idle for 60 minutes (`experimental.location_idle_timeout`, `packages/core/src/location-activity.ts:30`) is unloaded unless a session there is running or a terminal or client socket holds it, and its plugin with it, so a verdict that comes later waits for the next such request too (read from the code, not yet driven).
- The spool root is opened once at its canonical path (links above it, such as macOS's `/var`, are followed only then); a root swapped afterwards, or a link below it, refuses every access.
