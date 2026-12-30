# Work

An agent makes, lists, removes and lands isolated workspaces (copy-on-write copies of a repository's base) with the `work` tool, never with OpenCode's worktree tools, which are gone from its tool list. `create` answers the workspace's directory and branch and how to move there (`opencode_session_move`); `list` names each workspace's branch and unsaved work; `remove` trashes one, refusing one that holds work found nowhere else unless `force`; `land` merges a batch onto main, runs its gate and its accept check once each, pushes that commit when both are green, and trashes the workspaces; no check runs after the push.

## Sub-features

- `work-create`: `{ action: "create", branch }` answers `Created the workspace <path> from <base>, on branch <branch>.`, the workspace under `.work/<repo>/` beside the base (on the workbox, `workrift create <branch>`). A create cut off by an interrupt (a plugin reload) leaves its `work new` to finish, and a create of a name whose record still says `creating` waits for it and answers that workspace, never a `-2` (`tests/work-process.test.ts`, the interrupted mid-clone case: the process Rifts on the real `work` binary, WORK_BIN or `work` on PATH, which fail `no work binary given` without one). When that `work new` is gone (its `.lock-<id>` free: a reboot, a crash), the create fails at once naming `work rm <name>`; a live one that outlasts the wait fails naming it too.
- `work-list`: `{ action: "list" }` answers `Workspaces of <base>:` with each one's branch and `clean` or its unsaved work.
- `work-remove`: `{ action: "remove", name }` moves a workspace to the trash; one holding work found nowhere else is refused, naming it, unless `force: true`.
- `work-land`: `{ action: "land", workspaces }` answers `Landed <n> workspace(s) as one push: <sha> …`; a red gate or accept check is the call's own answer, naming the check and its log, and pushes nothing. After a push only the post-land step (`rift.postLand`) is owed: one a server restart cut off runs again from the next server's minute check (`mods/work/memory/post-land-owed.test.ts`), and it wakes the session only when it has work to report or did not run; an owed-steps file that cannot be decoded is kept aside as `post-land-owed.json.bad-<ms>`, never written over (`mods/work/filestore/debts.test.ts`).
- `work-renamed`: a call to the retired `rift` name is answered by `cmd/tool-names` pointing at `work`.
- `no-worktree-tools`: no request offers `opencode_worktree_create`, `_list` or `_remove`.

## How to get to it (user POV)

- The agent's `work` call, direct, or a kernel cell's `tools.work(...)`.
- A root that runs orchestrate units reaches the same model through the `orchestrate` tool's `lane` and `land` ([orchestrate.md](orchestrate.md)).

## Driving it with the world

- **Preconditions:** the work plugin loaded on its memory doubles (one base, a landing config with a gate and an accept check).
- **States:** default (create, list, land). Open, loading, empty, refused and error are `n/a` here: the refusals are in `cmd/work/server.test.ts`.
- **World suites:** `cmd/work/work.sim.test.ts`
- **Code:** `cmd/work/`, `tests/plugin-start.test.ts` (its real check that the bare entry starts with the work binary on PATH, among daily's server plugins)

1. **Create.** Prompt `verify: call work {"action":"create","branch":"feat/x"}`. The answer starts `Created the workspace /code/.work/app/feat-x from /code/app, on branch feat/x.`
2. **List.** Prompt `verify: call work {"action":"list"}`. The answer is `Workspaces of /code/app:` and the line `- /code/.work/app/feat-x · branch feat/x · clean`.
3. **Land.** Prompt `verify: call work {"action":"land","workspaces":["feat-x"]}`. The answer starts `Landed 1 workspace(s) as one push`; the accept check ran before the push, and only the `integrate` workspace is left.

## Driving it with real OpenCode

- **Real:** `tests/work.test.ts`, `tests/plugin-start.test.ts`

1. **Not on a scratch server.** `verify:seed` refuses the work plugin, which makes and trashes workspaces of real repositories. Its real proof is `tests/work.test.ts`, run with `WORK_BIN` naming the `work` binary and `OPENCODE_DEV` the fork: a workspace made under `.work/<base>/`, a commit in it, a refused remove and a forced one, a land its red accept check refuses with nothing pushed, the same land after the check is mended with one push to the bare origin, and a bare list through `work` plus a near-miss pointer when calling `rift`. `tests/plugin-start.test.ts` starts daily's server plugins on a scratch service, the work plugin listed bare as daily lists it: a setup that fails (no `work` on the service's PATH) fails it.

## Gotchas

- Without `WORK_BIN` and `OPENCODE_DEV`, `tests/work.test.ts` skips: `work` is not on the host's PATH yet.
- `work gc` empties the trash for good; no drive runs it.
