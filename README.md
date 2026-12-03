# OpenCode mods

Our orchestration harness and Prime look on OpenCode 2.x. The fork's public
plugin hooks supply the UI; orchestration policy lives in this repository.

Notification times include the calendar date, seconds, AM/PM, and the time zone
(for example, `Nov 25, 2026, 2:00:00 PM EST`). Pool notices, wakes, and
background question letters use the owner's Eastern time on both the Mac and
the workbox, switching between EST and EDT with daylight saving time. Sabbath
and latch notices use their configured place's time zone. The shared
`decider/notification-time.ts` formatter changes prose only; timestamp fields
in RPC responses, metadata, and storage keep their original numeric or ISO
formats.

## Your daily `opencode`

```sh
bun run daily            # build the fork, write ~/.local/bin/opencode, merge the config
bun run daily --skip-build
bun run daily --no-upstream  # skip the upstream merge
bun run daily --dry-run      # fetch upstream, say what would merge, change nothing
```

On the Mac, the host that owns the fork, `daily` first merges upstream
OpenCode into the fork (`scripts/upstream.ts`): it fetches `upstream/dev`
and, when origin's `prime-look` lacks some of its commits, merges it
(`--no-edit`) into origin's head in a worktree of the fork of its own
(`~/.local/state/opencode-daily/upstream-merge`, kept between runs so its
`node_modules` stay warm), never in the checkout `OPENCODE_DEV` builds. A
`prime-look` with commits origin lacks is not merged (the merge would publish
them). A clean merge must then install as its lockfile says, pass the fork's
`bun run check` (lint and typecheck, what its pre-push hook runs, so the push
skips the hook), pass the fork's feature checks (`bun scripts/fork-checks.ts
--fork <merge>`: the fork package tests of each feature the owner keeps,
listed once in `scripts/fork-checks.json`; a red test, a listed file the merge
lost, or a run that could not finish under its load wait, lock, 6 GiB disk
floor or time bound holds the merge, the report naming the test and the
upstream commits), and pass the acceptance tests most exposed to host changes
(`tests/prime-*`, `tui-cpu`, `mail`, `orchestrate`) with `OPENCODE_DEV` at the
merge, niced and without `ANTHROPIC_BASE_URL`. Green, the merge goes to origin
first, and only once origin holds it does `prime-look` fast-forward to it (its
working tree too, where it is checked out), so this build is of it. When origin
moved during the merge, its push is refused and the merge starts over from
origin's new head, at most three times. A conflict (aborted), a red check or a
push that fails leaves `prime-look` as it was, prints the conflicting files,
the failing check or the push's cause, writes them to
`~/.local/state/opencode-daily/upstream-conflict.md` for an agent to resolve
(a red or unpushed merge is kept on branch `daily/upstream-merge`), and the
install goes on with the fork as it is. The report goes once `prime-look` is
current again. The workbox skips the step and pulls origin `prime-look`.

By hand, `bun run daily` installs the checkout's HEAD commit the way the
update installs a target (below), never the files as they stand: an edit not
committed runs only in the dev launcher (`bun run verify:launch`), and daily
says so before it starts, with the count of files under `opencode/` that
differ from the commit. It makes the build's plugin tree from that commit, out
of the checkout's object store, under the builds lock
(`mods/update/process/install.ts` `installByHand`), and runs the tree's own
`daily.ts --stage --from-tree`, which installs the tree's dependencies
(`bun install --frozen-lockfile`), builds the fork in `OPENCODE_DEV`
(default: the `prime-look` checkout) as a release binary whose version names both
commits, `<release>-prime.<fork 8>.<dotfiles 8>.tree`
(`mods/update/process/pin.ts` `versionOf`), so an update of the plugins
alone is a new version too and every open TUI moves onto it at its idle
moment, as for a fork update; copies it to `~/.local/share/opencode-prime/`,
and writes `~/.local/bin/opencode`, a launcher that runs the installed build
(below: a staged build only once the handoff installs it) without
`ANTHROPIC_BASE_URL`, so OpenCode's Claude traffic never routes through
TeamClaude's proxy, even when an agent session on TeamClaude starts it.
`~/.local/bin` precedes `~/.bun/bin`, so a new terminal runs it, and
`opencode2` stays the stock release. As a `latest` build it shares the stock
release's database, logins and background service; the version change
restarts that service as ours. A failed stage removes the tree only when its own
make made it: a tree that stood (the running build's, a good, staged or previous
one) stays whole. A run on a commit the host already runs, proven and with its
tree, builds and restarts nothing: it writes the settings and says so. On a
clean host with no logins yet, the first install is, in order: clone the fork
(`OPENCODE_DEV`) and run `bun install --frozen-lockfile` in it (daily
refuses a fork with no `node_modules`, `scripts/fork.ts`, and leaves the
fork's install to the owner of that checkout rather than run it unasked); then
`bun run daily -- --stage-only`; then `bun cmd/pool/signin.ts <label> --email
<address>` once for each Claude account (a store that holds none says so and names this
command); then `bun run daily -- --skip-build`, whose handoff proves the
build. `--stage-only` makes the tree, the build, the launcher and the settings, then no restart,
no health check and no provider or login request. Its only requests are
step 0's fetch of the fork's origin and the public model catalog
(models.opencode.ai, else the fork's snapshot); a service started later also
fetches the verified target from GitHub (the update plugin). Starting the
service proves nothing by itself: once the logins are signed in or carried, `bun run daily
-- --skip-build` (the build staged already) runs the handoff, whose health
check proves the build. The tree names the pool's login store even before it
exists, so logins carried after it is made are read. A health check that finds no provider login at all on a host
says `no provider login on this host: sign in or carry the logins` and keeps
the build (`mods/update/health.ts` `SignedOut`). Each
build's plugins are listed in its own tree's `config/` (below): the Anthropic
auth plugin (`cmd/anthropic-auth`), the pool (on the Claude logins in
`~/.local/share/opencode-prime/pool-auth`, the pool's login store, named
whether or not it exists yet, and with Claude's cache life as `cacheLifeMs`), orchestrate, the
guard, the kernel, status, the queue, git, idle compaction, auto-title,
session mail, background questions, wakes, the image tool, skills, the work
tool and tool names, the cache, and in the TUI's list Prime, status, the queue
and background questions.

The settings that belong to a build follow each update in its own tree,
beside its plugin entries (`scripts/daily.ts` `treeSettings`, derived when the
tree is made from the model catalog read then): each role agent's model
(implementor, verifier, worker: the newest Opus) and a one-hour prompt
cache for Claude (`providers.anthropic.settings.cache.ttl: "1h"`), in the
tree's `config/opencode.json`. So a new Opus release reaches the role agents
with the next update, and no update writes `~/.config/opencode`. The rule for
a key set by hand: for the keys a build names
(`agents.{implementor,verifier,worker}.model`,
`providers.anthropic.settings.cache.ttl`) the build's value wins over the
owner's global `opencode.json`, as daily overwrote them at every install
before; no TUI or command writes either (the TUI's model picker keeps its
choice in `~/.local/state/opencode/model.json`, the server's config update
writes only `shell`). Every other key, and every other field of those
objects, is the owner's. A project's config still wins over both. The fork
folds them so: the tree's `opencode.json` loads after the global one and
before a project's, each agent folded field by field and a provider's settings
key by key. A role model set by hand in the global `opencode.json` therefore
loses to the build's; the stage log names the build's roles each update
(`roles (this build's, over a role model set by hand …)`). The orchestrator's
own model is not one of them: it stays the global `model` or
`agents.orchestrator`. The update's health check counts the providers of the
models in effect, by the same fold (the last config's model per agent). A TUI
of one build attached to the service of the next sees the next build's role
models: each process reads its own build's tree. The tree's `config/cli.json`
lists TUI plugins alone: the theme and the tab scope are the owner's, picked in
the TUI (`/themes`, `/settings`), which writes them to
`~/.config/opencode/cli.json`, and a pick lasts into every later TUI (the
TUI deep-merges the tree's `cli.json` over its own, so a key there would win).
Then, by hand only, daily writes what no tree carries, the same for every
build, never a plugin entry: `autoupdate: false` in
`~/.config/opencode/opencode.json` (the fork's CLI reads its update policy
from the global config directory alone; daily also removes the retired
`experimental.background_compaction` an earlier run wrote), the Prime theme's
name and the `window` tab scope (a TUI window's tabs are the sessions opened
in it, not every TUI's on the machine) in `~/.config/opencode/cli.json`, each
only where that file has none, never over a value there, whoever wrote it, the
Prime theme's file in `~/.config/opencode/themes/` (the TUI finds theme files
there and in a project's `.opencode/`, never in a tree, so a changed theme
file reaches a host by a by-hand run), and the resident location's config. The
role models and the cache lifetime an earlier run wrote into the global
`opencode.json` stay there, overridden by the tree. Every other key and every
plugin entry is kept, and each file is written only when its text changes
(`cli.json` only when a default is added).
Rerun it after a fork change. The stage writes what the
host now runs to `~/.local/state/opencode/installed.json`, OpenCode's own
record of the installed build (the version, the binary, the builds it
superseded), with the dotfiles and fork commits and the last build that
passed a health check (`mods/update/record.ts`). The new build is `staged`
there: the running build stays the installed one until the update's handoff
(below) restarts onto it, and it is `good` only once its health check
passes. By hand daily then restarts through that handoff and exits with its
code: 0 only for a proven build.

## The update

Each host's OpenCode updates itself. The update is a server plugin
(`cmd/update`, its model in `mods/update`) that daily loads on every host;
only the resident location's copy acts, so a host runs one updater.

- **The target.** An accepted batch verdict records what every host installs:
  orchestrate (its `fleet` option, `{ dotfiles, fork }`, which daily writes)
  takes the heads the batch file beside the verifier's report
  (`<run dir>/<batch>.md`) names in its one machine line, exactly
  `Heads: dotfiles=<40-hex sha> fork=<40-hex sha>` (both full commits, which
  the orchestrator resolves before writing), never prose and never a
  checkout's HEAD. A batch file with no such line, two, or one in another form
  (a short hash, one repository) publishes nothing (no kept commit stands in). It never moves the fleet
  back: each head must descend from the current target's (`git merge-base
  --is-ancestor`). A batch it does not publish says so, `fleet: <batch>
  accepted, but NOT published: <why>`, in the root's context, the run's
  `log.md` and the server's log; a published one adds its line to `log.md`.
  It pushes an annotated tag to the dotfiles origin as `refs/fleet/verified`
  (`mods/orchestrate/git/fleet.ts`). The tag points at the verified dotfiles
  commit; its message is `{dotfiles, fork, batch}`. One ref, written whole,
  read with one fetch, and recorded only when origin holds both commits. The
  push is leased on the tag it read (`--force-with-lease=refs/fleet/verified:<tag>`):
  when another host published meanwhile, it reads the ref again, checks again
  (the same commits, forward only) and pushes once more; refused again, it
  says `NOT published` like any other refusal.
- **The check.** At start, every ten minutes and when asked (RPC
  `dotfiles-opencode.update` `check`), the plugin fetches the ref and compares
  it with `installed.json`. A host on a proven tree build of the target does
  nothing; a staged build of it, or one installed without its proof, goes
  straight to the wait and the handoff. A proven build of it with no tree is
  not current: the update makes the tree build of the same commits. Every
  build's version ends in `.tree` (`<base>-prime.<fork 8>.<dotfiles 8>.tree`,
  `mods/update/process/pin.ts` `versionOf`): a build that binds its own tree
  loads other plugins than an older build of the same commits that did not,
  so it is another build at another path. Its tree is never made beside a
  binary that runs (a service started there bound both lists, 2026-11-20: all
  25 tree plugins failed with "Duplicate plugin ID"), the good build's binary
  is never overwritten, so a sick first restart has a build to roll back to,
  and every open TUI moves onto the new build at its idle moment. A target
  this host failed on (its tree, its build, a refusal, or its restart, rolled
  back or given up) is kept in
  `~/.local/state/opencode-update/rejected.json` and never built or restarted
  onto again until another target comes. One check runs at a time; a newer
  target during a run is the next run.
- **Build ahead, with its plugin tree.** The update fetches the target's
  commits into the live checkout's object store (`git fetch`, no move), reads
  the version the build will have, and makes the build's plugin tree
  (`mods/update/trees.ts`, `filestore/trees.ts`, under the builds lock): a
  checkout of the target's dotfiles commit beside the build,
  `~/.local/share/opencode-prime/opencode-<version>.plugins/`, installed and
  sealed, its `config/` naming its own plugin paths. Then it stages from that
  tree: `bun <tree>/opencode/scripts/daily.ts --stage --from-tree
  --fork-target <sha> --dotfiles-target <sha>`, run in the tree, which builds
  the fork's commit and records the build `staged` in `installed.json`, with
  no config written, no install and no link into the live checkout, and no
  upstream merge (the post-land step still merges upstream). A build whose
  version is not the tree's stages nothing. The live checkout never moves for
  an update: the running service and every open TUI reload a local plugin
  whose files change, so a checkout moved under them ran the target's plugins
  on the running fork (2026-11-19: Prime called the fork's new `ui.Spinner`
  on a fork without it, for the 7 minutes of the Mac's build; the same move
  reloaded the update plugin and cut its own run). Each process binds its own
  build's tree at its start (the fork's `adjacent-config.ts`), so a process
  holds only its build's plugins, for its life. An edit in the live checkout
  therefore loads in no normal session (the owner's choice, 2026-11-20: a
  fixed copy per build); it hot-reloads only on a scratch service run from
  source, `bun run verify:launch` and `verify:tui`
  (`.claude/skills/verify-opencode`). A failed tree or stage writes
  nothing and rejects the target; a failed stage deletes the tree only when
  its own make made it (`Trees.make` answers `Made` or `Stood`, read under
  the builds lock; `service.ts` `stageInTree`, which daily by hand runs too),
  so no tree is left beside no build and no stage ever removes a tree a
  recorded build or `current.plugins` names. A run killed between the make and
  the stage leaves its tree, which the next make answers as standing and the
  prune takes once no record names it. The launcher stays on the running build:
  the staged one's client would replace the shared service, since the record
  names neither it nor a build it superseded (workbox, 2026-11-18: each TUI
  opened in the wait restarted the service). Only the record's writes move it,
  the handoff's install and its rollback (`mods/update/filestore/stage.ts`
  `writeLauncher`). A failed stage has moved nothing and rejects the
  target. The build is exactly the target's fork commit, whatever
  prime-look's HEAD (which a land's post-land merge moves): daily builds it in
  a detached worktree of the fork pinned there,
  `~/.local/state/opencode-daily/fork-build`, made on first use and moved to
  each target after, and never moves prime-look for it. A binary whose
  version (`-prime.<fork 8>.<dotfiles 8>`) names another fork or dotfiles
  commit fails the stage, and `installed.json` names the commits built
  (`mods/update/process/pin.ts`).
- **The restart.** Once the build is staged the handoff starts at once,
  whatever the host's sessions are doing; only the Sabbath rest
  (`mods/orchestrate/sabbath.ts`) holds it, and a newer target while it waits
  is built ahead first. The restart cuts running turns and subagents, roots
  included, and the server resumes them: a cut turn finds OpenCode's note "The
  server restarted while you were working. Continue from where you left off
  without repeating completed work." as its newest message and runs again (up
  to ten times per turn), and a subagent's parent hears it end as usual. A
  running shell command does not survive: `opencode service restart` stops the
  shell daemon with the old service, so a foreground command's call ends
  interrupted (its turn resumes and runs it again if it needs it) and a
  background command is gone with no notice (a real restart, 2026-11-18). The
  owner accepts that loss over holding updates for busy roots.
- **The handoff.** A detached process outlives the service it restarts; it
  runs the next build's own handoff, from its tree
  (`<tree>/opencode/cmd/update/handoff.ts`), so the restart, the health check
  and the recovery are the target's code. A record whose next build has no
  handoff in a tree starts none: the update fails at `start the handoff`.
  The handoff reads the running service's logins, then refuses, before any
  write, what it cannot install safely: a staged build with no tree beside it
  (rejected at `tree`), and a server config that lists a plugin entry of ours
  (the checkout's `opencode/mods` and `opencode/cmd`, the old auth loader,
  the built-ins off, the retired names: `filestore/configs.ts`) or does not
  read (rejected at `config`; the line names the file and the repair, remove
  the entries under `<checkout>/opencode` from `"plugins"`, or install commit
  51fc7c9f first, which strips them). A refusal gives up with nothing changed
  and no restart. Then it names the staged build installed, points the
  launcher at it and links `current.plugins` beside the launcher to its tree,
  `opencode service restart`, then the health check (every configured local
  plugin loaded in the resident location, the pool's status answering
  accounts, which spends nothing, and a login, a pool account or a stored
  credential, for each provider the configured models use: the default
  model and each agent's; on Linux, the service in its own
  scope, below; how it reads, below). A provider that had a login before the
  restart and has none after it fails like a plugin; one that had none before
  either is reported (`no anthropic login: sign in with opencode auth login`,
  in the log and the notice), never rolled back, since a rollback cannot bring
  a login back. A failure, or a failed restart, rolls back at once (a tree is
  installed fresh and checked at its make, so nothing is installed again): a
  record write naming the last good build installed, and a restart on it. A
  good build with no tree is no rollback: the handoff gives up on the new
  build, saying `the good build <version> has no plugin tree; not rolled
  back`. A step of the rollback that fails gives up. It ends proven (exit 0,
  the build recorded good), rolled back (exit 2) or given up (exit 1); either
  failure shows the owner's notice and rejects the target, that target alone:
  a newer one, by either commit, installs as usual. TUIs follow by
  themselves. A proven handoff prunes, then runs the host's commands script
  from the checkout as it stands (`local-bin.sh` on the Mac,
  `workbox/install-bin.sh --apply` on the workbox): `rex-show`, part of the
  plugins, links through `current.plugins` alone, so it runs from the
  installed build. An update's effects, in order: fetch, make the tree,
  stage, hand off; record, restart, record (good), prune, the host's commands.
  No update moves the live checkout or writes a global config, and each
  process binds its build's tree at its start, so every start holds exactly
  its build's list (the model's I5, `mods/update/model.test.ts`
  `plugin trees`).
- **Plain-Bun commands.** Each production file a tree runs as its own
  process (`bun <file>`, not a plugin: the `cmd/` entries, `scripts/daily.ts`,
  the kernel's worker) is declared in `mods/update/trees.ts` `COMMANDS` with
  the packages it imports and a probe (arguments, exit code, output). The
  root install owns their runtime: `effect` and `@effect/platform-bun` pinned
  together, and a command's composition root provides `BunServices.layer`
  (and `Digest.layerWebCrypto` where it hashes), so it needs no OpenCode
  process (and, but for `daily.ts`, which builds the fork, no
  `OPENCODE_DEV`). Run one from the
  installed tree, `bun ~/.local/share/opencode-prime/current.plugins/opencode/cmd/<plugin>/<file>.ts`;
  on another host, the same path over SSH (`ssh <host> bun …/current.plugins/opencode/cmd/…`),
  never the synced checkout, whose fork links name a source checkout. A command
  that reads a store reads a copy of it. `scripts/runtime-imports.test.ts` keeps
  the list whole (every entry declared, each graph within its packages, one
  `effect` release, and the tree's Bun seeds exactly the probed commands);
  `tests/cli-tree.test.ts` runs each probe on the checkout, and
  `tests/cli-tree-installed.test.ts` on the made tree
  `TREE_OPENCODE=<tree>/opencode` names (its probes, its import graph exactly
  resolved, its servers' platform imports and its Effect pins), which it
  requires (unset, it fails
  `no installed tree given`; the acceptance runner owes it `off until
  enabled`, by name, in a run that has no tree).
- **The TUI's plugins.** A tree's `config/cli.json` lists every plugin
  package that exports `./tui` (`cmd/*/package.json`): `trees.ts`
  `tuiPluginsOf`, derived, never a list kept by hand. Their order is the
  TUI's load order, so the order the sidebar draws its sections in:
  `TUI_ORDER` (Prime first, status with the pool's section second), and a
  plugin it does not list after those, by name (Queue). A tree's server
  entries carry no TUI part, so a plugin missing there drops out of every TUI
  (2026-11-20: the Queue sidebar); `scripts/daily-configure.test.ts` fails
  when a package with a TUI part is missing from the list.
- **Old builds.** Each build in `~/.local/share/opencode-prime/` is about
  200 MB. A proven handoff, as its last step, deletes the builds nothing
  needs (`mods/update/builds.ts`): it keeps the installed build, the staged
  one, the newest three superseded builds in `installed.json`'s `previous` (a
  TUI on one moves onto the installed build) and the good build, every build
  a running process executes (Linux `/proc/<pid>/exe`, `ps` elsewhere), and
  any build changed in the last ten minutes; a build's tree goes and stays
  with its build, and a tree a running command line names stays. When what runs does not read, it
  deletes nothing. It reads the record and lists the directory holding the
  builds lock (`~/.local/state/opencode-prime/builds.lock`, a `flock`), which
  daily holds from its copy of a build through the staged record's write; a
  prune that waits two minutes for it deletes nothing. Only
  `opencode-<release>-prime.<8 hex>.<8 hex>.tree` entries are builds, with
  those named before trees (the same without `.tree`), and those of
  the old format, `opencode-<release>-prime.<8 hex>`, from before the version
  named the dotfiles commit, kept and pruned by the same rule: daily's copy in
  flight (`<build>.copy-<pid>`, or an older daily's `<build>.<pid>`),
  `pool-auth` and the rest stay. Each deletion and
  its size go to `update.log`. A rollback or a give-up deletes nothing.
- **How the health check reads.** It reads the registered service over HTTP
  (`~/.local/state/opencode/service.json`), never through `opencode api`:
  that client's `Service.ensure` stops a service that misses three 2 s
  probes, and on a loaded host the check's own reads killed the service it
  waited for, every minute (workbox, 2026-11-12). Each read first boots the
  resident location (`GET /api/location`) and waits for its plugins
  (`GET /api/model` answers 503 until they are active), so a list read
  mid-activation is "still activating", never a plugin "not loaded". It
  reads again until a final answer or four minutes.
- **The service's own scope.** On Linux the background service
  (`opencode serve --service`) asks the user manager, as the plugin loads,
  to move it into a transient `opencode-service-<pid>.scope` in `app.slice`
  at `CPUWeight=1000` and `IOWeight=1000` (`mods/update/placement.ts`;
  `busctl --user call … StartTransientUnit` with its pid). A TUI starts the
  service from its own cgroup (a terminal unit, an SSH login), where it would
  share its CPU weight with every agent's job; in its own scope it wins the
  CPU under load. A fixed `opencode.service` would not hold: a TUI's
  `service ensure` races any restart for the port. The plugin answers where
  the service runs (`dotfiles-opencode.update` `placement`), and the health
  check fails a service that runs outside its scope under the user manager.
  A Mac has no cgroups; the service runs where its TUI started it.
- **One handoff at a time.** The handoff marks
  `~/.local/state/opencode-update/handoff.json` with its pid before it
  names the staged build installed, and drops the mark once the build is
  proven or rejected. Every check reads the mark first: while its process
  lives (`ps -p`, no signal) and for at most 20 minutes, nothing builds or
  restarts, so the restarted service's own check never starts a second
  handoff. A mark whose process is gone, or older than that, holds nothing.

There is no load gate and no notification (the owner's call). Each step is a
line in `~/.local/state/opencode-update/update.log`; a failed update also
shows in Prime's TUI corner (`update failed · <plugin>: <cause>`), read from
daily's `upstream.json`, so it shows without the failed plugin.

Why a fork: stock OpenCode's plugin API covers the pool, the `/pool` pane,
the orchestrate guard, the Sabbath and the pace hold. It has no hook for the
transcript's message and tool rows, header, layout or composer chrome,
which the Prime look replaces, and no per-agent compaction window. The fork adds only those.

`/pool` opens a host-owned panel, which becomes fullscreen on a narrow
terminal. It is about one screen of bars, no sentences and no absolute
times: each pool's week as a bar with its share used and its pace in two or
three words (`on pace`, `ahead of pace`, `under pace`), then one line per
account: its week as a bar with a tick where an even pace would be now, the
share used and the time to its reset; its 5-hour window as a small bar when
that binds (70% used or more, or fuller than the week from 50%); its Fable
week when it has Fable use or a Fable reset. A held account shows its reason
(`needs sign-in`, `limited · back in 3h`) in place of its bars, and a reset
being worked or a claim that failed within a day one line under its account.
Then one line each: the resets held, by kind, with the time to the first
expiry; the fleet's new agents per host; Antigravity's groups, when read. A
bar's colour follows its pace, not its share. The running agents are the
dock's, not the pane's. Reads refresh every two seconds while open, retain
the last reading on errors (the header says `stale`), and stop when closed.
The pane takes focus when it opens; Esc or `q` closes it, and `/pool` from
the prompt toggles it.

`bun run gamut up sim` loads these server and TUI plugins with a scripted
model and a scratch home. See [the gamut testbed](testbeds/gamut/README.md).
It makes no live model request.

## Prime

`cmd/prime` is the Prime look's TUI plugin (`dotfiles-opencode.prime`), the composition
root of `mods/prime`. `daily` loads it first in `cli.json`, with the Prime
theme, and its server half (`server.ts`, the reply style below) in the server
plugins, before memory. The mod has three parts.

- The domain is the mod's root files, plain TypeScript with no OpenCode,
  OpenTUI or Solid. It covers what each row says: a tool group's header
  and tree rows (`group.ts`), a call's preview, counts and time (`call.ts`),
  a kernel cell's calls (`kernel.ts`), diffs (`diff.ts`), notices
  (`notice.ts`), a step's end row (`step-end.ts`), the pinned ask
  (`ask.ts`), subagent navigation (`subagent.ts`), the top bar and dock
  (`chrome.ts`), the dock's wake item (`wakes.ts`), the goal line
  (`goal.ts`), the prompts waiting in the inbox and the loader's words
  (`pending.ts`), the update notice (`update.ts`), and the detail levels
  with their row gaps (`detail.ts`).
  `session.ts` holds the session data it reads, typed as plain values.
- The components are in `tui/`. They read the host only through the `Host`
  contract in `tui/host.ts`.
- `opencode/host.ts` builds that `Host` from the plugin context. Each read
  goes straight to the context, so it stays reactive. The wakes come from
  the wake mod's RPC (`opencode/wakes.ts`, ids from its protocol file
  `@dotfiles/opencode-wake/wake`, decoded with Prime's own schema). A part
  of a step (`partOf` in `session.ts`) and the context usage (`usage.ts`)
  are worked out from the session's messages and the location's models; the
  goal comes from OpenCode's goal RPC (`opencode/goal.ts`: read on a
  session's first read and on reconnect, kept current from its `changed`
  events).

Each finished turn, interrupted or errored ones too, ends with one right-aligned row in the dock's faint colour
saying when it ended (`turn-time.ts`): `9:12 PM ET` in the owner's zone (the plugin's `zone` option, default
`America/New_York`), then the host's own time when its offset differs (`9:12 PM ET · 02:12 UTC` on the UTC
workbox), and the date first once the turn is older than the owner's today (`Nov 16 9:12 PM ET`).

The dock under the composer counts the session's work:

```
◆ 0 subagents  ·  1 job  ·  1 wake
```

A running shell counts as a job, once, beside the session's jobs: the fork runs
each local shell in its process daemon, outside the server, so it outlives a
restart as a job does. The line has no shells count; the Shells tab is reached
by ←/→ from the Subagents tab. The count line shows only while something is
active: a subagent working, a shell or job running, or a wake or monitor pending. With all four at zero it is not
drawn at all (no row, no blank), and it comes back with the first one;
an unread notice keeps it too.

Beneath it, one row per orchestrate unit the family's subagents work
(`mods/prime/units.ts`): a subagent's description in the skill's form,
`<role> <unit> r<N> — <purpose> (lane: <path>)`, names its unit and lane;
any other description is a unit of its own, named by the description. The
row reads the unit's name, its track from new to landed (`●` the stages
passed, `◆` the one it is at, `○` those ahead, each mark in its stage's
column on every row), the stage's word, `×N` while N agents work it, then
what its newest agent does and how long; never a role or a model, which the
opened unit shows:

```
dock-routes       ●──◆──○──○  build  ×2  running bun test · 1m 12s
batch-7           ●──●──◆──○  verify     reading the batch · 40s
Explore parser 1  ●──◆──○──○  build      reading parser 1 · 12s
```

The stage comes from the dock's own data: `build` while an implementor or
worker works or waits on it, `verify` while a verifier does, `new` while
its only agent is latched, and `landed` once its lane landed (the root's
completed `orchestrate`, `work` or `rift` land calls, whose metadata names
each workspace pushed, after its last agent ended). A unit whose agents
have all ended and whose description names no lane (a worker, a verifier
batch, a free-form subagent) is done: its last mark filled, the word `done`.
One with a lane that has not landed keeps its last stage, dimmed. There is no
`landing` stage: nothing the dock reads says a land is under way. Only a unit
with a live agent (working, waiting on its own shell or child or on the owner,
or held) shows; every other one (landed, done, ended unlanded, or one whose
state the host no longer knows) hides, counting toward neither the dock's
height nor its count, until ctrl+o, with the dock holding the keys on its
Subagents tab, shows them (the hint line names it: `Ctrl+O show finished`),
and again hides them. The list puts the units an agent works now first (the
newest activity first), then those waiting on the owner or held, then the
rest, the newest activity first.
Narrower, the track goes first (once the row cannot keep eight cells of the
update and its age), then the update, then the line is cut at its end. Inside
a subagent the mark column `› ` marks the unit of the one shown, and that
unit's row stays while the dock's line is not drawn.

The rows take as many lines as the dock's tallest tab (each tab's rows up to
six, and the line under them past that; `dockHeight` in `mods/prime/rows.ts`),
whichever tab shows and whether the dock holds the keys or not, a shorter
tab padded with blank lines under it: moving through the tabs, the caret
entering or leaving and ctrl+o at the limit move nothing above the dock.

At most six rows show; the line under them counts the rest
(`+33 more · ↓ to see all`). The mouse wheel or a trackpad over the rows
scrolls them in place, a row a step, the strip keeping its height, and the
line then says where you are (`7–12 of 39 · 6 above, 27 below · ↓ to see
all`). The wheel there never scrolls the transcript, and the wheel over the
transcript never scrolls the rows. The place holds while rows tick and change
state, a row that leaves while scrolled (a unit landing) keeps the window full, a click opens
the row it shows, and the rows start at the top again whenever they hide and
come back (`windowed`, `scrolled` and `countLine` in `mods/prime/rows.ts`).

The wake item shows only while the session has wakes pending or notices
unread, in the success colour while any is pending (the warning colour with
only notices); its parts drop from the right as the row narrows. It is read
again on the wake mod's `changed` event and every 2 seconds.

The job item (`1 job`, `2 jobs`, after the shells) counts the session's jobs
(the wake mod's long commands, [Jobs](#jobs)) while any runs, in the success
colour, and goes once none runs, as an ended shell leaves the shell count. It
is read over the wake mod's `jobs` RPC on the same `changed` event and poll.

The dock's line is also its tab line. ↓ on an empty prompt (the cursor on
its last line, no history to walk) gives the dock the keys: the caret is an
underline under the active tab's label or under a row's first words (a
unit's name), in their own colours, never a fill and never a column
of its own (`tui/words.tsx`), and the hints name the keys of
what it is on on a line the dock already draws: the line under the rows
(`+4 more`, `5 of 10`) when there is one, else the tab line's right end, cut
at their end before any tab gives way. Nothing moves when the dock takes the
keys: its height and every cell's character, ground and colour stay as they were, the underline the one change
(`cmd/prime/prime-dock-still.sim.test.tsx`). ←/→ move between the tabs (Subagents, Shells, then
Jobs, Wakes and Monitors where the line counts them), the rows under the
line switching with them; ↓ moves the caret onto the rows and down them, ↑
back up to the tab line and on to the prompt; Escape returns to the prompt
from anywhere, and a printable key types there. No panel pops up
(`dock.ts` holds the caret's state, `tui/dock-nav.tsx` its keys, a keymap
layer the Host binds, `dockKeys`, and `tui/chrome.tsx` `Dock` draws it). A
click on a count gives the dock the keys on its tab. On a phone-sized
terminal (`rows.ts` `compact`: under 60 columns or 30 rows) the dock is its
tab line alone; ↓ from the tab line into a tab's rows opens them (the same
six-row limit, `k of n` and hints), they stay open across ←/→ and back
up on the tab line, and the dock collapses again once the prompt has the
keys (Escape, a typed key) (`dock.ts` `opened`;
`cmd/prime/prime-dock-narrow.sim.test.tsx`).

```
 ◆ [5 subagents]  ·  2 jobs  ·  1 wake · 1 monitor   Down rows · Ctrl+O show finished · ←/→ tabs · Esc back
 corpus-hp  ●──◆──○──○  build  ×2  Porting Corpus HP · 12s
 ...

 ◆ 5 subagents  ·  2 jobs  ·  1 wake · 1 monitor   Enter output · Ctrl+D kill · ←/→ tabs · Esc back
 ◇ [printf 'serving on :4000\n'; sl…]  serving on :4000  running  12s
 ◇ printf 'watching src\n'; sleep…   watching src      running  12s
```

(`[…]` marks the underline here.)

Each tab shows the dock's row limit (six) at a time; past it the window
follows the caret and the line under the rows says where (`5 of 10`), or how
many more (`+4 more · ↓ to see all`, the way down giving its place to the
hints while the dock holds the keys). On a
row: a unit opens its newest agent with Enter and a running one interrupts
with ctrl+d; a shell shows its output with Enter and dies with ctrl+d; the
Jobs tab lists the session's jobs, running first, then those that ended in
the last 30 minutes (the id, the note, the command, its state, `running`,
`exited 2`, `killed`, `timed out`, `lost`, and how long it ran), the caret's
job's last log lines under the rows, Enter the whole job, ctrl+d kills a
running one (its end letter still wakes the session); the Wakes and
Monitors tabs list a row per pending alarm (`◇ <note>  wake · once  pending
in 9m 59s`) or monitor (`◆ <command>  <newest output line>  watching  40s
checked 0s ago`), soonest first, Enter shows the whole entry (its full note,
a monitor's newest output in full) and ctrl+d cancels it as `wake_cancel`
does. A tab that empties goes from the line, the caret moving to the first
tab; with none left the prompt has the keys. A monitor's newest output is
the wake server's memory of its last check since that server started.

The Shells, Jobs, Wakes and Monitors rows share their tab's columns
(`panel.ts`, `tui/panel.tsx`): the state's diamond, the name, what it last
did, its state in a word, a live time and, where the data says, how long
since it was last heard from. As the dock narrows the parts drop in turn:
the last-heard age, the state's word, then what it last did; the name is
cut, and the name and the time go last.

`tests/prime-panel.test.ts` runs `scenarios/prime-panel.ts` at 160 and 80
columns; the rows it asserts and the scenario waits for are one list,
`ROWS` in `scenarios/prime-panel-rows.ts`. The host's own background-work
panel is no longer opened by ↓; only the command palette's "Toggle subagent
picker" (the host's `session.child.first`) still opens it.

A session goal (the fork's `/goal`) shows only as one line right above the
composer, in its state's colour, and nowhere while there is no goal
(`goal.ts`, `GoalLine` in `tui/chrome.tsx`):

```
● goal · ship the dock · 2↻ · /goal pause · /goal cancel        (active, success)
‖ goal paused · Paused by the user · /goal resume · /goal cancel  (paused, warning)
✓ goal met · ship the dock                                        (met, muted, gone after 10 s)
```

`N↻` counts the continuations sent since the goal was set or last resumed.
The objective truncates first, then the commands drop, then the count. The
continuations themselves draw no rows (the host hides a synthetic message
without a description). `tests/prime-goal.test.ts` runs
`scenarios/prime-goal.ts` for the dock and the goal line.

An install restarts the service onto the new build, while a TUI already
open keeps the one it started with. While the service's version (its
`/api/info`) differs from the TUI's own, a quiet notice sits at the left end
of the dock's model line, and in the home footer's status on the home
screen; no toast, nothing while the two match (`update.ts`, `UpdateNotice`
in `tui/chrome.tsx`):

```
update available · restart to update  ·  upstream +12 · merge blocked     claude-opus-5-5 · 64k (32%)
```

The upstream part counts the commits of upstream OpenCode (`upstream/dev`)
the installed build lacks, and says `merge blocked` while daily's last merge
of them stopped (its report `upstream-conflict.md` is there); it shows only
past 0. `bun run daily` writes it to
`~/.local/state/opencode-daily/upstream.json` before it restarts the
service (`upstreamReading` in `scripts/upstream.ts`; a host that does not
own the fork fetches its `upstream` remote first, and with no such remote
writes none). The service's version and that file are read at the TUI's
start and again each time its event stream connects, which every install's
restart brings about, the version tried again while the new service still
boots (`opencode/build.ts`, `filestore/upstream.ts`); never per frame.
`tests/update-badge.test.ts` proves both on a real TUI.

A model step's tool calls are one group: a header over a `├`/`└` tree,
ended early by answer text. The step's thought is the tree's first node, its
label in a tool name's colour and its first line faint; at All (Ctrl+O) the
whole thought hangs under it. A step that only thinks is a one-node group
headed `Thought` (`Thinking` while it streams, the glyph blinking in the
accent). The Overview shows no thoughts. A finished worker's notice is a
group too, its result the body; below All it is its header alone until a
click opens the whole answer in place (the next click closes it; Enter on
the worker's row in the dock opens its session), and All hangs every body:

```
● Read 1 file · ran 1 command
├ thinking  Planning the check
├ Read money.py
└ Ran printf '1 passed\n'

● General finished · Fix CSV quoting
└ CSV quoting fixed.
  Quoted fields keep their commas.
```

`tests/prime-thoughts.test.ts` runs `scenarios/prime-thoughts.ts` for both.

A compaction reads as one line below All, such as
`◇ Compacted automatically · 171k → 6k tokens · 12.0s` (`compaction.ts`,
`tui/compaction.tsx`). A manual one says `Compacted`. A failed or cancelled
one says so in the warning tone, and a running one is the live spinner
line with the time it has run (`Automatic compaction · 57s`), the wait's
only row. The two numbers are the compaction request's own tokens: its prompt
(the context it compacted), then its output (the summary). The time runs to
the next message the run writes, because the host keeps no end time on a
compaction. At All (Ctrl+O) it is the host's whole block, with its rule and
the summary. This needs the fork's `session.message.compaction` slot. A host
without the slot draws its own block at every level, but then Prime's
typecheck fails on the unknown slot name.

A prompt the runner has not taken yet (sent while a turn or a compaction
runs and waiting in the session's inbox) is not in the transcript and takes
no row there: it waits in one list above the composer, oldest first, and
enters the transcript at its place the moment the runner takes it
(`pending.ts`, `Queued` in `tui/chrome.tsx`, the inbox read through the
host's `data.session.pending`). The list holds both kinds: a steer, which
goes in at the runner's next step (`◌ queued · …`), and a prompt sent to
the queue with leader+Enter, which goes in once the turn ends (`◌ after the
turn · …`). It replaces the host's own `N queued · …` box through the fork's
`session.composer.queued` slot, so no prompt shows twice. A click offers
that kind's actions, as the host's own rows do: a steer `Move to queue` or
`Delete`, a queued prompt `Send now` or `Delete`; the host's Queued prompts
picker (its `undo`, back to the composer) stays on its command. A hidden
prompt's transcript row gets no gap through the layout rule's `messageID`.
Only a prompt that waits behind a turn the runner is busy on is listed: the
host says the session runs and the current run has taken something. A
prompt sent to an idle session is just being sent and shows in the
transcript at once, never as a row (`waitingPrompts` and `isWaiting` share
that one rule, so a prompt shows once, as a row or a message).
Both hooks are on the fork's `prime-look`; an older fork fails Prime's
typecheck on them.

```
◌ queued · Also update the docs.
◌ after the turn · Afterwards tag the release.
```

While a turn runs and a prompt waits, the hint line above the composer
names the escape plugin's key that interrupts the turn and sends what waits
(`Ctrl+Enter interrupt and send`, `sendHint` in `pending.ts`; the key read by
the command's id through the host's `keymap.shortcuts`, so the hint shows
only while that plugin binds one; see Escape).

While a leader chord waits for its next key (after Ctrl+X, until the next
key, Escape or the leader's timeout), that hint line reads `Ctrl+X …`, the
keys in the accent, in place of its hint: the host keymap's pending sequence
read through `keymap.pending` (`pendingLeader` in `pending.ts`), so no row
moves. The stock composer shows the same in its footer status when Prime is
off.

The loader under the transcript reads `Executing · 13s`, from the run's first
step, so a waiting prompt never restarts the clock. While a compaction of
the current run runs there is no loader: the compaction's own row spins and
counts from its start (`Automatic compaction · 57s`, `Compaction · 4s` for a
manual one), so the wait is one row, and reads as the finished compaction
row once it ends.
`tests/prime-queued.test.ts` runs `scenarios/prime-queued.ts`: two steers
and one queued prompt sent during an automatic compaction wait above the
composer as one list under the compaction's timed row, with no blank row for them in the
transcript and no host box, then the steers read in the transcript in the
order sent under `Executing`, and the queued prompt after them once that
turn ends. `tests/prime-idle-send.test.ts` runs `scenarios/prime-idle-send.ts`
and reads frames captured back to back from each Enter: a prompt sent to an
idle session (a new one, and one whose turn ended) shows no queued row in
any frame and stays in the transcript from its first; a steer and a queued
prompt sent during a turn show as rows and move to the transcript without a
frame that shows them in both.

The shells count is the session's running shell commands. A click on it
opens the session's shell list (`shells.ts`, `opencode/shells.ts`), read
fresh from the host's shell routes each time: running first, then the ones
that ended, newest first, 30 at most. Each shows its description (else its
command's first line), then `state · runtime · last line`:

```
Running
  Blocking sleeper  running · 3s · no output
Ended
  Long sleeper      killed · 3s · tick 1
```

ctrl+k kills the highlighted running command (the host's `shell.kill`) and
lists again; Enter shows its output's tail, and closing that returns to the
list. A shell call the host moved to the background (see Background
shells) ends its row with `moved to the background`, muted, at Details and
All; one started with `background: true` reads `Started <command> in the
background`. A shell call on a handle reads by its action: `check` reads
`Checked sh_…`, `wait` `Waited on sh_…`, `kill` `Killed sh_…`, and `list`
`Listed shells` (`shellAction` in `mods/subagents/shell.ts`, which the
subagent rows read too: `waiting on sh_…`, a wait that only waits); the
row's body is the handle's output, without the header line the row already
says. Older transcripts' flag forms (`{ id }`, `{ id, wait }`, `{ id, kill:
true }`, `{ list: true }`) read the same, and their `shell_list`,
`shell_read` and `shell_kill` calls still read `Listed shells`, `Read sh_…`
and `Killed sh_…`.
`tests/prime-shells.test.ts` runs `scenarios/prime-shells.ts` for all of it.

`.oxlintrc.json` fences both layers. The domain may import only `effect`,
`@dotfiles/opencode-subagents/*` and its own root files. `tui/` may not
import `opencode/` or `@opencode/*`.

### Emphasis

A reply draws a few `[[Word]]` pills as coloured chips, and the "In the
queue" section's lead labels with their state's diamond. Both come from one
table, `emphasis.ts`, which also builds the prompt section that teaches the
chips (`guidance`, sent by the server half: [the reply style](#the-reply-style)).

```
Disk is at 61% after the cleanup  ● Measured , down from 89%.     ← [[Measured]]
- The upload check broke  ✗ Failed: 3 tests  on the token step.   ← [[Failed: 3 tests]]
- ◈ Running (mine): the 95% disk watch.                            ← **Running (mine):**
```

- Chips, taught: `Measured ●`, `Inferred ○`, `Guess ?` (the evidence
  labels the task-ending rule asks for), `Done ✓`, `Failed ✗`, `Blocked ◆`,
  `Skipped ◌`, and two solid ones for what still asks: `Costs money $`,
  `Irreversible !`. A word may carry short detail after a space or colon
  (`[[Done 12/12]]`). `Passed` and `Unverified` are drawn as `Done` and
  `Guess` but not taught. Anything else in `[[…]]` (a wiki link, `[[ -f x ]]`)
  stays as typed.
- A chip is a space, its mark, a space, the text and a space: exactly as wide
  as `[[text]]`, so a pill closing mid-stream never reflows the reply. A soft
  chip is its tone on a ground tinted 22% toward it, a solid one the
  ground's colour, bold, on its tone (`chipColors` in `tui/tone.ts`). The
  marks are Prime's own; no Nerd Font is needed.
- Labels are recognised, not taught: a bold span that opens a paragraph or
  list item and names one (`Running`, `Waiting on you`, `Waiting (yours)`,
  `Waiting`, `Dated`, `Scheduled`, `Held`, `Next`) gets the diamond and tone
  the subagent rows give that state (`SYMBOLS`, `stateTone` in
  `mods/subagents/line.ts`) in front, two cells.
- Nothing is rewritten: the stored text, copies and exports keep the pills as
  typed; code (`` `[[Done]]` ``) stays as typed; with `session.markdown` set
  to source nothing is drawn. The TUI option `emphasis: false` turns it off.

How it draws, with no fork change: `tui/prose.tsx` wraps the host's
`ui.Markdown` in a box and, when it mounts, `attach` in `tui/emphasis.ts`
sets the inline hook of the opentui `MarkdownRenderable` under it (public
since opentui 0.9, which writes every paragraph, heading and table cell
through it, the streaming preview included). The hook runs after any hook
the host set there, on blocks whose source holds `[[` or `**`, and splits
the drawn spans at each pill outside a code span and in front of a lead
label (`previewEdits`); a pill that closes the streamed text is drawn whole
though opentui still holds back its last `]`. Setting the hook redraws the
blocks already shown, so a reply mounted mid-stream needs no rebuild.

`mods/prime/emphasis.test.ts` holds the vocabulary, the splitting on both
paths and the width law; `mods/prime/tui/emphasis.test.ts` runs `attach` in
opentui's test renderer with its real tree-sitter (the final frame, a table
cell, a streamed reply that never shows a closed pill as typed, the source
view); `cmd/prime/prime-emphasis.sim.test.tsx` runs `scenarios/prime-emphasis.ts`'s
reply in the fork's TUI on the simulated host and holds its frame to the
scenario's (`sim-tui/golden/prime-emphasis/`). The scenario writes
`emphasis.png`, and with `SCENARIO_EMPHASIS=off` `emphasis-plain.png`, and
records every frame of the stream (`emphasis-stream.json`, the closed pills
any showed as typed: none).

#### The reply style

The server half, `cmd/prime/server.ts`, teaches the chips: its `context`,
`compaction` and `generate` hooks add `guidance()`'s `<reply_style>` section
(about 1,000 characters, 250 tokens) to the system prompt of every request
that sends a session's conversation; a title request gets none. Daily lists
it right before memory, so memory's digest stays last.

- Root sessions only. A subagent's answer is read by its orchestrator, not
  scanned by the owner, so a subagent gets none.
- Only a session whose first request the plugin sees. At a session's first
  sighting the plugin reads it: a parent, or a context that already holds an
  answer or a compaction (a session older than the install), means none, for
  good. So an install rewrites no live session's cached prompt.
- Frozen per session. The text a session got (or none) is kept in the
  plugin's storage under `reply-style:<sessionID>` (`mods/prime/opencode/reply-style.ts`,
  the pattern of the kernel's frozen descriptions) and sent byte for byte for
  the session's life; a changed vocabulary reaches new sessions only, so a
  word taken out of the table stays drawn (an accepted word) for the
  sessions that learnt it. A deleted session's entry goes.
- The decision is `mods/prime/reply-style.ts` (`sectionOf`, `firstSection`,
  the `ReplyStyles` contract; its in-memory store in `memory/`). The server
  option `rules: false` sends the section to no session.
- A headless root (`opencode run`, a wake's new session) gets it too, and
  nothing draws there; the section's last rule keeps chips out of anything a
  program reads. `~/Developer/personal/dotfiles/AGENTS.md` is unchanged: its
  rule (each claim carries its evidence or a label) stands, and the section
  says how to write the label in this terminal.

`cmd/prime/prime-rules.sim.test.ts` runs the plugin on the simulated host (a
new root gets the section once on each request, its compaction's too, the
same bytes; a subagent and a session older than the plugin get none; a
restart on new words keeps a live session's; `rules: false`; a deleted
session). `tests/prime-emphasis.test.ts` runs the scenario with both halves
and memory in OpenCode, `SCENARIO_DUMP=1`: every root request holds the
section once, at one place, before memory's digest, and a worker's holds
none (`requests.json`).

## Background shells

The fork (branch `shell-handles`, on `bg-shells`, and `shell-action` for the `action` input) makes every `shell` call
return a handle, and the same tool acts on it: there are no separate
shell tools. A handle is

```
{ id, state: "running" | "exited" | "killed", exitCode?, signal?, timedOut?,
  runtimeMs, output, next, truncated, backgrounded?: "start" | "limit" | "user" }
```

in the call's structured output and its metadata (less `output`), and in
its text as a header line, then the output:

```
sh_1aea1ab24… · exited 0 · 0.2 s
sh_1aea286ba… · running · 2.0 s · moved to the background at its 2 s limit
sh_1aea290bd… · running · 0.0 s · started in the background
sh_1aea2979c… · running · 3.1 s · moved to the background by the user
```

A foreground command that ends before its limit returns its handle already
exited, with the output a shell call has always shown. One still running at
its limit moves to the background and the call returns its running handle,
with the last 20 lines so far and how to act on it. The call's `timeout` is
that limit in milliseconds: it never kills a foreground command. With no
`timeout` the limit is `experimental.shell_background_after` from the
config, else 600000 (10 min); `0` never moves it (`timeout: 0` blocks
until the command ends). `background: true` returns the running handle at
once, and there `timeout` is a kill deadline. ctrl+b (the host's
`session.background`) moves a running call at once (`backgrounded:
"user"`). A `description` on the call names it in the list and the dock's
list.

The input's `action` says what the call does:

| Input | Does | Header notes |
| --- | --- | --- |
| `{ action?: "run", command, workdir?, timeout?, description?, background? }` | runs a command; its handle when it ends or moves. `action` may be left out when `command` is given | `started in the background`, `moved to the background at its N min limit`, `moved to the background by the user` |
| `{ action: "check", id, offset? \| lines? }` | checks it: its state and the output since the last look (its last 40 lines at most), from byte `offset`, or its last `lines` lines; 64 KiB at most | `next N` (the `offset` to read on from), `N earlier bytes not shown`, `the oldest output was dropped` |
| `{ action: "wait", id, ms?, offset? \| lines? }` | waits up to `ms` (600000, 10 min, by default) for it to end, then checks it | `still running after waiting 0.5 s` |
| `{ action: "kill", id }` | stops it, then returns its final handle | `it had already ended` |
| `{ action: "list" }` | `{ shells: [{ …state, size, description, command, started, background }] }`; a line per shell: `sh_1 · running · 2.0 s · 7 bytes · Long sleeper` | |

The schema is one flat object with an `action` enum, not a root union
(Anthropic and OpenAI refuse a tool schema whose root is `anyOf` or
`oneOf`), so the tool checks which fields go with which action: a field
that is not its action's fails naming the fields it takes (`action "kill"
takes id, not lines.`), and a missing `id` or `command` says so. Its rest
is open, so the flag forms before actions reach the tool rather than being
dropped, and fail naming the action form: `{ id, kill: true }` with `The
shell tool has no kill field; use { action: "kill", id: "sh_…" }.`, and
likewise `{ list: true }` and `{ id, wait }`; a bare `{ id }` asks for the
action. An id reaches only the session's own shells; another fails with
`No shell sh_… in this session`. A kill sends SIGTERM to the command's process group, then
SIGKILL to whatever of the group is left after 3 s; the record and output
stay readable.

A background command that ends on its own, or that the reader kills (the
dock's list, the composer's shell tab), notifies the session with its final
handle: the notice's text is the header and the output since the agent's
last look, and its metadata carries `handle`. The agent's own kill returns
the final handle and sends no notice; so does a `wait` that sees the end.

In a kernel cell the shell is methods, not input fields
(`mods/kernel/worker/shell-handle.ts`). `await tools.shell({ command,
workdir?, timeout?, description?, background? })` only runs a command and
resolves to a live handle: `.id`, `.state`, `.exitCode`, `.signal`,
`.runtimeMs`, `.output`, `.next`, and `.refresh()`, `.read({ offset?, lines?
})`, `.wait(ms?)` (10 min by default) and `.kill()`, each a shell call with
its id that updates the handle in place and resolves to it. `await
tools.shell.handle(id)` rebuilds one, and `await tools.shell.list()` gives
one for each of the session's shells from a single list call (with its
`.description`, `.command`, `.started` and `.background`; `.output` empty,
`.next` the output's size, the read position left where it was). The
methods call the tool with its actions (`check` for `.refresh()` and
`.read()`, `wait`, `kill`, `list`). An input with an action other than
`run`, or with `id`, `ms`, `offset`, `lines` or an older flag (`kill`,
`wait`, `list`), throws a TypeError naming the method to use. A kernel
restart keeps a handle's data but not its methods.

```ts
const dev = await tools.shell({ command: "bun dev", background: true, description: "dev server" })
await dev.wait(2_000) // dev.state, dev.output
for (const shell of await tools.shell.list()) if (shell.state === "running") await shell.kill()
```

Output is kept on disk in two files of 8 MiB each: `<id>.out` holds the
newest bytes, and when it fills it becomes `<id>.out.1`, replacing the one
before. So a shell keeps its last 8 to 16 MiB; a check says when the oldest
was dropped. The host keeps the 100 newest ended background shells and the
25 newest ended foreground ones, and sweeps output files after 7 days. The
server has `POST /api/shell/:id/kill` and `GET /api/shell?exited=true`.

### Subagents

A session lists, reads and stops its own subagents with the
`subagents` tool, which the kernel plugin adds beside the kernel
(`mods/kernel/subagents.ts`, `mods/kernel/opencode/subagents.ts`), so a
session without the kernel has it too: `{ action: "list" }`, `{ action:
"get", sessionID }` (its state and last message) and `{ action: "stop",
sessionID }`. It has no wait: a subagent reports when it is done, as a
message to its parent, so a parent never blocks on one and the owner's
messages never queue behind a wait. A call that asks for `"wait"` is
refused with that hint.
A state is `running`, `done`, `stopped` or `failed`, read off the host's
session (its newest execution still runs, else its last outcome). Only the
session's own descendants are reachable; any other session is refused with
`… is not a subagent of this session`. A stop is the host's
`session.stop` (the fork's, branch `subagent-stop`; upstream's plugin API
has only `interrupt`), on each of the subagent's own subagents, deepest
first, then on it, each waited on up to 30 s to settle. It ends the
session's turn, cancels the background work it owns (its shells) and its
queued prompts, and marks it stopped until a new task resumes it: while
stopped, a notice (a cancelled shell's, a subagent's report) does not wake
it, and a period of it the owner starts reports nothing to the parent. The
host settles a running subagent as cancelled, so the parent hears it once in
a `<subagent state="cancelled">` notice and never as finished. A second stop
changes nothing.

In a kernel cell, `await tools.subagent({ agent, description, prompt })`
resolves to a live handle (`mods/kernel/worker/subagent-handle.ts`):
`.sessionID`, `.description`, `.agent`, `.state`, `.message`, `.note`, and
`.stop()`, `.read()`, `.refresh()`, each a `subagents` call
with its sessionID that updates the handle in place and resolves to it.
`await tools.subagent.handle(sessionID)` rebuilds one (after a kernel
restart, which keeps a handle's data but not its methods), and `await
tools.subagent.list()` gives one per subagent. Orchestrate reads a stopped
step's session as handed back `stopped`, never as the verdict an earlier
turn wrote; a stopped verifier gave no verdict.

```ts
const probe = await tools.subagent({ agent: "worker", description: "probe", prompt: "…" })
// End the turn: its report arrives as the next message. To call it off:
await probe.stop()
```

## Orchestrate

`mods/orchestrate` holds the orchestrate skill's rules; its plugin is
`cmd/orchestrate`. It defines the role agents, the one compaction window
every role and primary agent runs at (400k tokens, `WINDOW` in
`compaction.ts`; a model whose own window is smaller compacts at its own) and
their five-minute prompt cache (`ROLE_CACHE_TTL`, the per-agent
`request.settings.cacheTTL` that `cmd/anthropic-auth`'s `http.request` hook
writes over the provider-configured lifetime, raised by the pool to the provider's hour once a
role's session outlives it; the main session keeps the provider's hour),
routes each subagent call to a role, latches a new start the pace holds, writes each role's start and hand-back to its unit's
`log.md`, and stops agent work over the Sabbath. Its
options are `log`, `now`, `place`, `fullAgent`, `codex`, `unitLog`, `skill` and `fleet` (the checkouts an accepted verdict records the verified target from; The update).
An absent option takes its default. A
malformed one stops the plugin at setup, with a message that names it. An
older config's `ledger`, `cadence`, `guard` and `drops` are ignored.

### The orchestrator, the one primary agent

The plugin makes the `orchestrator` agent from build's fields (its prompt,
permissions and model) under its own name and description, with the skill's
section after build's prompt in each of its requests, and makes it the
default a new session opens with. It is the only primary agent (owner,
2026-11-30: "There shouldn't be a build or plan agent"): build and plan stay
defined, since the orchestrator is build's copy, but hidden, so the agent
cycle (Shift+Tab), the agent picker (`/agents`) and the host's default offer
neither, and a config's `default_agent` naming build no longer wins. A root
session still on build or plan (one made before the orchestrator, or moved
to plan by a cycle) runs its next input as the orchestrator: the
`experimental.wake` hook switches its agent before that input's first
request, recorded on the session, which shows the orchestrator from then on
and keeps the model picked for it. A subagent keeps its agent, build
included; the roles, general and explore are unchanged. Plan's mode texts
(the host's "You are in Plan mode" and its leaving note), which such a
session's stored prompt and history still hold, are taken out of every
request (`mods/orchestrate/primary.ts`). `tests/primaries.test.ts` proves it
in real OpenCode across a restart that adds the plugin
(`tests/primaries/run.ts`), and `tests/orchestrator-tab.test.ts` on the
TUI's pty.

### The orchestrate tool

The plugin adds one direct tool, `orchestrate` (`mods/orchestrate/tools.ts`:
its input, its one description, every answer's and refusal's words), whose
actions are the run's steps for the root session that runs its units. Its
description tells the loop in order: lane → implement → ready → land →
verify. It keeps nothing between calls: every answer is computed at the call
from the run tables (the status mod's `STATUS` RPC over the skill's
`status.ts`, through `Runs`) and the base's workspace list (the rift RPC's
`list`), so a restart or another root session gets the same answer.

- `orchestrate({ action: "lane", unit, run?, branch?, source?, purpose? })`: the unit's
  workspace, named for the unit (on the workbox as `workrift` names it, after the
  branch) on `branch`, else `<run>/<unit>`, else `feat/<unit>`. A unit whose
  workspace exists is answered that workspace, and nothing is made. A workspace is a unit's
  by its branch's last segment, and on the Mac also by its folder's name; on
  the workbox a folder name, which workrift derives from the branch, is never
  read as a unit (unit `feat-y` is never given unit `y`'s `feat-y`). The
  answer ends with the `(lane: <path>)` its implementor's description takes
  (`laneNote`; `lanePathOf` reads it, and the `(rift: <path>)` notes wrote
  before the rename). One lane is one unit's, on one branch, for its life. A
  lane `lane` makes is marked on its branch (`branch.<branch>.orchestrate-lane`
  set to the lane's path, beside the purpose, over the rift RPC's `create` with
  `mark`; `list` reads it back as `madeOn`, through merges, rebases and
  switches; a copy of the lane never reads it, since it names another path). A
  marked lane now on another branch is reused (`reusedOf`): `lane` of its unit
  refuses, naming both branches and the fix (a lane for the unit the branch
  names, which is then made). A marked lane that is detached (a rebase or merge
  stopped part way) is still its unit's: `lane` answers it with a warning, and
  a land refuses with "finish or abort the rebase or merge". An unmarked lane
  (made before the rule, by `work` or workrift by hand, or by another run)
  whose branch is not the one its name would be made for (on the Mac the
  branch's last segment is not its folder, `<name>-2` to `-9` aside; on the
  workbox its folder is not workrift's for the branch; or detached) is only
  warned of (`strayOf`): `lane` answers it and a land lands it, each with the
  warning and the fix. A land's and a verify's own checkouts (`integrate`,
  `post-land`, `land-accept`, `verify-*`) are never flagged. A
  `branch` whose last segment is not the unit is refused with `<prefix>/<unit>`.
  `purpose` (one line, at most 80 characters, the outcome in words) is kept as
  the lane's branch description (`branch.<branch>.description`, set over the
  rift RPC's `create` or `describe`, read back by `list`), shown in the answer
  (`Purpose: …`, else a hint to give one: allowed missing for this release),
  in the implementor's description `implementor <unit> r1 — <purpose> (lane:
  <path>)` and in `status`. The answer starts with a warning, never a refusal,
  for a unit name that ends in a round (`-r2`), is only a code (no word of
  four letters) or starts with a segment every other lane shares
  (`namingWarnings`), each naming what to use instead.
- `orchestrate({ action: "land", units?, departs? })`: the work plugin's land
  of the named units. A name resolves to the one workspace that is that unit's;
  `{ unit, path }` is taken as given; an unknown name, or one two workspaces read
  as, is refused with the `{ unit, path }` form. A marked lane off its branch is
  never landed: by name or by path the land refuses with the fix, and a land
  with no units and `next:` leave it out; an unmarked one lands with a warning. With no `units` it lands
  every unit the run tables show `ready` that has a lane, and with none it
  says what to name. A named unit in another state than `ready` lands, its
  answer starting `orchestrate: warning: <unit> is <state>, not ready; landed
  as asked.` A unit whose newest findings say `changes` and are not older
  than its newest request lands too, after `orchestrate: warning: <unit>
  lands with r<N>'s changes verdict open (<findings>).` After a land that
  pushed, each landed unit the run tables hold moves to `merged <pushed
  commit>` in its log.md (log.ts `--current`); a missed line changes no
  answer, since `status.ts` reads git. `departs` still decodes and means
  nothing.
- `orchestrate({ action: "verify", head? })`: a verify of main, named
  `batch-main-<short head>` (`head`, else origin's default branch head, read
  then). Its base is the head of the newest batch file, `<run dir>/verify-*/batch-*.md`
  or `<run dir>/batch-<k>.md`, whose findings beside it hold a verdict line (its
  `Head:`, else the dotfiles commit of its `Heads:` line); with none, the fifth
  first-parent merge before the head, and the answer says so. It writes
  `<run dir>/verify-main-<short>/batch-main-<short>.md` (`Base:` and `Head:` in full, the
  first-parent merges between them, each unit whose request's head is in the
  range with its dir, round, spec and request, and with the `fleet` option
  the one `Heads: dotfiles=<sha> fork=<sha>` line), into the run dir that
  holds a unit of the range, else the first `orchestrate.dir`, else the first
  run. Then the workspace `verify-<name>` at the head, and the one `subagent` call,
  `verifier batch-main-<short head> r1`, its prompt naming the batch file;
  its findings beside it make the batch file the `<batch>.md` an accepted
  verdict publishes the fleet target from (git/fleet.ts `batchFileOf`).
- `orchestrate({ action: "verify", batch, head? })`: the verifier's clean
  checkout, the workspace `verify-<batch>` detached at `head` (default: origin's
  default branch head, read then), and the `subagent` call that starts it.
  Any unit-name-shaped batch (`batch-<k>`, a unit, `main-<sha>`) is taken.
- `orchestrate({ action: "status" })`: each run's open units with their
  states, each one's lane with its purpose (a marked one off its branch flagged
  `REUSED:` or `DETACHED:`, an unmarked one `warning:`, each with the fix), and one `next:` line: the land call when a unit is
  ready with a lane, else the verify of main when it is due, else a wait for
  the implementors' hand-backs, else none.

A land's and a status's answer start with one line, never a refusal, when a
verify of main is due: `orchestrate: <N> lands on <branch> since the last
verify (<short sha>, <H> h ago): orchestrate({ action: "verify" }).`, at
`VERIFY_EVERY` (5) lands since the last verified head, or one land once the
last verify is `VERIFY_MAX_AGE_MS` (24 h) old (`tools.ts`). The count is of
lands, not commits (`landsOf`): the run dirs' units whose newest request's
head is in the range (`git rev-list <base>..<head>`, one read), so a unit
that a land fast-forwarded counts as one that it merged; or the
first-parent merges (`git log --first-parent --merges`) when they are more, a
land with no unit dir. Both are read on the default branch (origin's
`origin/HEAD`, else `main`, else `master`) by `MainLine`
(`git/main-line.ts`); the run dirs' files by `RunFiles`
(`filestore/run-files.ts`). No ledger, cache or ref keeps any of it.

A unit's state is the skill's `status.ts <run dir> --repo <checkout>`: its
log's last state, except `merged` when the head its newest
`round-N-request.md` names is an ancestor of the default branch, whatever its
log says; merged and dropped units are left out of its table unless `--all`. A
verify's `verify-*` dir (its batch file, findings and fleet lines) is no unit.
Its `Verdict` column is the newest findings' verdict with its round
(`changes r1`). The status mod reads each run of `tmp/orchestrate/*` and of
each directory `git config --get-all orchestrate.dir` names in the checkout.

A subagent is refused `lane`, `land` and `verify` (the root lands); `status`
answers it. A call carrying another action's field (a `land` with `unit`, a
`lane` with `units`) is refused with a call that decodes. Its workspaces and land
go to this location's work plugin over the rift RPC
(`@dotfiles/opencode-work/rpc`), on the model the `work` tool runs on; a
`work` land runs as it always does. `orchestrate` is in the kernel's
`HOOKED_TOOLS`, so a cell's call passes the same hooks.

The model (the domain files at `mods/orchestrate/`):

- Facts: `SubagentStarted` (the agent, why it was routed there, its
  model, and `lowered`, the
  variant a worker asked for and does not run at, and `fast`, what came of
  a start's fast ask),
  `SubagentLatched` (a held start kept to start later: what holds it, why,
  when it opens and when it is decided again) and
  `SubagentFinished` (the child session and how it ended).
- Commands: `StartSubagent`, `OpenLatch` (a latched start decided again at
  its time), `UseTool` (any other tool call) and `FinishSubagent`. Each one
  is decided only from inputs gathered beforehand: the clock, the place, the
  asked agent, the child's agent and latch, the role's model and the pace
  hold.
- Rejections: `SabbathRest` (when work resumes) and `StillLatched` (a
  follow-up to a child whose latch has not opened). `PaceHeld` (whose pace,
  the reason, and when it opens) refuses a held start only when no latch can
  be kept for it. The ledger records each one as a `denied` event row.
- Aggregate: `ToolCall`, keyed by the session and call id, with its
  commands, facts and their rejections in `tool-call.ts`. Every command
  goes through its `decide`; `model.ts` holds the handlers. A kernel cell's
  tool calls share the outer call's id, so `decide` never reads state.
- Values: the Sabbath and `SabbathRest` (`sabbath.ts`), role routing
  (`role.ts`, over `agents.json`), the compaction window and keep-list (`compaction.ts`),
  the pace answers and `PaceHeld` (`pace.ts`), and a unit's moves on a role's
  start and hand-back (`unit-log.ts`).
- Views: the host's ledger, the `orchestrate` binary's store (one per host,
  `ledger-store.ts`, over one `orchestrate mcp` child the plugin keeps). Each
  call line (`call-line.ts`) is its child's session row (`session-reports.ts`:
  agent, role, unit, round, model, start, end, outcome, verdict) and, for a
  start, a latch or a refusal, an event row of its routing codes; each unit
  move, verdict and land is its unit's row, receipt or landing
  (`unit-moves.ts`). The status pane, the dock, the heavy-check footer and the
  compaction ledger read it. A binary that is missing, too old or refused
  fails no call: the writes wait and retry, and the status says
  `ledger unavailable: <why>` once a session.
- Contracts: the pool's pace (`PoolPace`), the Codex admission script
  (`CodexAdmission`), sessions, models, the latches (`Latches`: the wakes
  keep a latch, and a latched child starts through the subagent tool),
  the host's ledger (`LedgerStore`), the call log and the step log over it, and the units' logs (`UnitLogs`), each a `Context.Service` in `service.ts`, with what every
  implementation owes in `laws.ts`. They are implemented in `process/` (the
  ledger, through the `orchestrate` binary), `ledger/` (the call log, the step log and the heavy agents, over the ledger), `filestore/`
  (the units' logs through the skill's log.ts), `opencode/` (sessions, models, the
  latches and the pool's pace over OpenCode's plugin context and RPC) and `codex/` (the
  admission script); `memory/` holds the doubles the plugin's seam test
  runs on.

The aggregate stores events, not state. The status pane reads the history
as the ledger's session rows, and no command needs the folded state.

The route (`role.ts`): a role or any other agent asked by name runs as
asked, and a former role name as its role. An untyped or general call runs
as the lean worker (under `fullAgent`, as the general agent). A call that
would run as the worker (untyped, general or `worker`) and whose
`description` names an orchestrate step runs as that role, reason
`described`, at the role's effort and pace: the orchestrator meant the role,
and only the role agent carries the protocol and the effort. The form
(`described.ts`) is the skill's, the role first (`verifier auth r1`), or the
role after a one-word lowercase unit slug with only a round and a note
behind it (`pkg-lower implementor`, `closure-flake verifier r1 (Opus)`).
A role mentioned in prose (`Fix the verifier's timeout`, `Implementor prompt
rewrite`) names none. A follow-up asking no particular agent (none, a
general one, or `worker`) keeps its child's agent (`continued`), and a
follow-up never changes agent by its description.

A new start routed to a role (asked by name or described) whose `model` is
the role's own (the model it would run on, at any variant or none, with or
without its provider) runs as if it named none, reason `model-dropped`: at
the role's effort, with the latch. Any other model a
call names runs as named.

Fast is asked per start, only when the owner asked for fast for that work:
the subagent tool's optional `fast: true` (the plugin adds the field to the
host's input and takes it out before the host's tool runs). The start then
runs on the fast mode of the model it would run on (`<id>-fast` in the
catalog, same variant). Naming a fast mode
as the model is the same ask, through the same path. With no fast mode
offered it runs standard. Either way its `call` (or `latched`) line carries
`fast` (`fast, as asked`, or that the model has none), and the parent's
answer starts `orchestrate: this agent runs on <model>: <that>.`. A start is
fast only because it asked: every start's model goes through one function
(`asAsked` in model.ts), which first reduces a new start's model to its
standard one wherever it came from (named, a fast parent's, the default, an
agent's config, a latch's), then applies this start's ask. A new start that
asks nothing under a fast parent runs standard, names that model to the host
(which would otherwise inherit the parent's), and its line says the fast mode
was not asked for. A follow-up keeps the mode its child started on unless it
says `fast: false`, and its line says `fast, as it started`; a latch opens
on its own start's ask. A row
draws a fast mode as its model with `fast` (`sol 6.1 fast`).

The units' logs (`unit-log.ts`): an implementor's start moves
its unit, by the call's `<role> <unit> r<N>` description, to
`implement`; its hand-back, the first line of its last answer when its
session goes idle (the fork's `experimental.idle` hook), moves it as the
skill says (implementor `ready` to `ready`, where it waits to land;
`blocked` to `blocked`). A
verifier moves nothing: it verifies a batch (`verifier batch-<k> r1`), and
the orchestrator logs each landed unit's moves from the batch's findings
(`ready → verify` at the land, then `merged`, `waiting(pr)` or the next
round). Each move goes
through the skill's `log.ts --current` into `<run dir>/<unit>/log.md`, the
unit dir being the one a path in the prompt or the hand-back names, else the
one `tmp/orchestrate/<run>/<unit>` in the session's checkout. None found, a
move the orchestrator already logged, or one log.ts refuses writes nothing.
A unit the root drops is its `log.md` line alone: no journal is kept.

A restart in the Sabbath rest (a crash, a restart by hand; the update never
restarts then) resumes every turn the old server left running, each opened
by the fork's synthetic notice marked `notice: "restart"`. The
`model.request` hook (`restart-hold.ts`) holds each model request of a turn
whose notice was written within the rest until the rest ends (30 minutes
after Saturday's sunset, the window `sabbath.ts` gives the update's gate and
the latch), and the server log says so. A turn resumed before the rest, a
prompt's turn, and every request outside the rest go at once.

The worker's ceiling (`capEffort` in `role.ts`): a call that runs as the
worker on a model at `#max`, asked by the call or inherited (a new worker
naming no model runs on its agent's model, else its parent's, at that
model's variant; `StartSubagent.inherited`), runs on that model at its
default effort instead, unless its description ends `(mechanical)`. The
call log's line says `lowered: "max"`, and the parent reads first in the
answer that it runs at the default and why. It lowers rather than refuses: a
root at max would otherwise have every worker refused, and a refusal costs a
turn and teaches the parent to add `(mechanical)` to get through. A role is
never lowered: a verifier at max for a batch with a deep unit's round 1 runs at max.

The worker's handoff: like each role, the worker is told (`agents/worker.md`,
through `agents.json`) to stop at its first compaction, write a handoff file
(the task, what is done, what is next) and end with `compacted: <path>. Start
a fresh worker from this handoff; do not continue this session.`

### An idle root with work to do

A root session owns an orchestrate run once it starts a step (`<role> <unit>
r<N>`) of one of the run's units, as the call log records it. When such a root
ends its turn (the fork's `experimental.idle` hook) while its runs hold units
in `plan`, `implement` or `verify` (the status mod's `STATUS` RPC, over the
skill's `status.ts`), it is steered once with one line:

```
idle with units in plan, implement or verify: alpha, beta; start them or name what you wait on.
```

Units in `ready` are ready to land at once, however few; no cadence holds
them:

```
idle with units ready to land: gamma, delta; land them with orchestrate({ action: "land" }).
```

With both, the ready units follow the first line as `… Units ready to land:
…`. Units from more than one run read `run/unit`; past eight the rest are
counted. The line is a steered synthetic message carrying the metadata key
`dotfiles-opencode.orchestrate.idle`, so its own arrival is not new input.

Once per idle period: after a nudge the root is not nudged again until new
input reaches it (the owner's prompt, a wake, a worker's notice). The nudge
is held while any of these stands:

- a subagent or shell still runs under it;
- input it heard during the turn still waits in its inbox (enqueued, and
  neither `session.inbox.delivered` nor `session.inbox.cancelled`): the
  session goes on with it, and that turn's idle, with its own background,
  decides. A prompt the owner takes back, or queued prompts a merge replaces,
  are cancelled and no longer wait;
- the owner drafts a prompt to it: the orchestrate TUI plugin
  (`cmd/orchestrate/tui.ts`) reports a composer holding text over the
  `IDLE.draft` RPC, again every 10 s while it stays; the server forgets a
  draft not reported within 30 s, and decides again 2 s after one clears;
- a wake, monitor or latch is set for it;
- a question to the owner is open (a background question, or a `needs-you`
  item in its queue);
- it named its wait: a `waiting` item in its queue;
- the Sabbath.

The aggregate is `IdleRoot` in `idle.ts` (commands `GoIdle`, `Hear`,
`ReportDraft`, `Nudge`; rejection `NotNudged` with its reason), the handler
`IdleRoots` in `model.ts`, over the contracts `StepLog` (the call log's
started units, `filestore/`), `Runs` (`opencode/runs.ts`), `RootHolds`
(the wakes, questions and queue RPCs, `opencode/holds.ts`) and `Steer`
(`opencode/steer.ts`). `tests/idle-root.test.ts` runs
`scenarios/idle-root.ts`: no nudge while the implementor runs or a draft stays,
one after the draft clears, the named wait in the queue (read off the
scenario's Queue sidebar, which `bun run daily` does not install), no second
nudge.

### A run that saw an older skill

Each run dir records the orchestrate skill version the run last saw, in
`<run dir>/skill-version`: the newest commit that touched the skill, read
through git from the checkout `~/.claude/skills/orchestrate` links into (the
`skill` option). When a root that owns the run goes idle (the same hook) and
the installed skill is newer, the root gets one steered note, metadata key
`dotfiles-opencode.orchestrate.skill`:

```
The orchestrate skill changed since run p5 saw it (0a1b2c3..4d5e6f7, 2 commits):
- feat(orchestrate): fan out, land in batches, verify each batch once on its merged head, fan out what follows
- test(orchestrate): log moves follow the batch machine: implement → ready → verify → merged or waiting(pr)
Run p5's departures, to check against these changes:
- common.md:12: Departs from Heavy checks fit the machine: benchmarks need the whole box for a minute
Reconcile the run's rules file once, as the orchestrate skill's references/run-rules.md says (When the skill changes). This note comes once per skill version.
```

The note restates none of the reconcile: the skill's `run-rules.md` is its
one home.

The departures are the lines holding `Departs from` in the run dir's own
top-level Markdown files (not its unit dirs). The run records the new version
once the note reaches the root, so each version reaches each run once; a
refused note is tried again at the next idle. A run seen for the first time
records its version silently, which is the version it started on. An older
installed skill (a checkout moved back) says nothing. No note over the
Sabbath, to a subagent, or about a run whose dir the status mod does not give
(it gives `dir` for each run in `tmp/orchestrate/`). Only runs are read; the
idle nudge above is its own. The rules are in `skill-drift.ts`, the handler
`SkillDrifts` in `model.ts`, over the contracts `Skill` (`git/skill.ts`),
`RunRecords` (`filestore/run-records.ts`) and `Tell` (`opencode/steer.ts`).

### The principles tool

The owner's principles are skills, `principle-<name>/SKILL.md`, kept out of
the automatic skill list (`disable-model-invocation: true`). The plugin adds
one direct tool for every session, the role agents included (they allow it in
`scripts/agents.ts`):

- `principles({ action: "list" })`: every principle with its one-line
  `Apply when …` description.
- `principles({ action: "search", query })`: the principles that match, best
  first (the phrase, then each word, in the name, the description and the
  text), each with up to three matching lines.
- `principles({ action: "get", name })`: one principle's full file, by
  `principle-<name>` or `<name>`; an unknown name fails naming the closest
  three.

It reads the files beside the orchestrate skill (the `skill` option's
directory) at each call, synchronously (`filestore/principles.ts`), so there
is no index to keep in step. The rules are in `principles.ts`.

### What the plugin keeps, and what still refuses

Until 2026-11-15 the plugin kept a batch machine per root in a ledger and
refused a land or a verifier start against six batch rules; the run's drift
from those rules reached 559, and a restart lost the root's units. That
machine, its ledger, its drops journal and its formal model are gone. No call
is refused for a batch rule; a land of a unit that is not `ready` lands with
a warning.

What stays, none of it kept between calls:

- **The unit logs**: a role's start and hand-back move its unit's `log.md`.
- **The heavy footer** (`mods/orchestrate/heavy.ts`): every implementor and
  verifier prompt ends with its heavy-check thread share,
  `max(4, floor(cores / (working + 2)))`, and says the batch runs the full gate.
- **The compaction note**: a root that compacts after it started any unit's
  step gets one message (no new turn): its `status` answer (or, when the run
  tables cannot be read, the error and the units it started), its ledger
  (`ledger.ts`: its queue items not done, its subagents now, each idle one
  whose hand-back no later call answered flagged `not woken since`, and its
  wakes, monitors and running jobs) and the re-read. A skipped note is logged
  at INFO with why.
- **The fleet target**: a verifier's `accepted` hand-back publishes the
  verified target once per verdict (`fleet.ts`, the `Verdicts` handler). A
  server restart forgets which verdicts it published, so it may read the same
  one again: the record then finds `refs/fleet/verified` already naming those
  heads, pushes nothing, and the run's log says `the verified target is
  already …` (`git/fleet-record.test.ts`). Only a batch of the dotfiles is
  the fleet's: the verifier's checkout (else its root's directory) must have
  the dotfiles checkout's origin. Another repository's accepted batch (a Bite
  verifier's) is not recorded and not told. The report is the last absolute
  path ending in `-findings.md` on the hand-back's first line, past any
  parenthetical after the verdict.

Still refused: a subagent's `lane`, `land` or `verify`; a malformed input;
the Sabbath, a latched child and a Codex implementor (`tool-call.ts`); and
whatever `mods/work` and `mods/guard` refuse (a red merge check never pushes;
one land per host at a time).

### Commitments

What a run owes is one SQLite record per repository per host
(`$XDG_STATE_HOME/opencode-orchestrate/<repo key>.db`, the key from the
checkout's origin, else from its repository's common git dir, a workspace
keyed as its base; `mods/orchestrate/record.ts`, `sqlite/record.ts`), never
prose: one commitment per promised outcome, its events and its rows written in
one transaction (`user_version` 1, a daily backup beside it, seven kept). A
file of a newer version is read and never written. Every free-text field
(titles, quotes, refs, plans, reasons, notes) passes one boundary that holds it
to one bounded line and redacts secret shapes.

- **`commitments`** (the root's tool; a subagent is refused): `add` makes one
  open, unowned commitment per part in one call, the call that records an
  owner's approval (`source_kind: "owner-answer"`, `source_ref`, `quote`);
  `assign` owns or re-owns one, with its waits (`after`: a commit on main,
  another commitment closed, a date, a manual word) and a review-by time (7
  days by default: every owned one has one); `order` starts an owner's and
  answers all its open ones; `release`, `decide` (with why and a guarantee),
  `defer` (keeps one open with why it waits), `reopen` (clears its reason, the
  history keeps it), `invariant` (declares one from a committed document),
  `word`, `route` (a hand-back), `list`, `history`, `import` (an Ergo
  register, table to table; its closes read `historical, unclassified`).
- **`follow_up`** (a worker's): one unowned commitment per finding, sourced to
  the session and its idempotency key, with the owner it suggests and its
  reason; it replaces a Follow-ups line.
- **Reasons are data** (`mods/orchestrate/reasons.ts`): a class and a pointer
  the plugin checks, never prose. A guarantee names an invariant the root
  declared (bound to the document's blob at HEAD) and is the only close by
  decision; a dependency names an open commitment whose chain is open and
  acyclic (checked in the write's transaction); a measurement names a receipt
  envelope under the checkout's `tmp/orchestrate/`, read through the host's
  file system with its realpath contained and its bytes hashed into the event.
  Each decided row has one close kind (guarantee, placed, historical; not-asked
  is the spec-items unit's), bound to its state by the schema.
- **Standings**, computed at each read and never stored: unowned, orphaned
  (its owner's lane is gone), overdue (past review-by), due (every wait met,
  not started) or held. Nobody says landed: a commitment lands only when the
  commit a land event claimed for it is on the default branch, by ancestry.
  A worker never closes one the owner approved; a root that does tells the
  owner, who can have it reopened. A close is flagged, and listed first, when
  the deciding session had no earlier event in this run; any earlier write of
  that session in the run (a word, an add, an assign) avoids the flag, so it
  says only that, not who the run's root is. A reopen keeps the flagged close
  in the history.
- **Created without the root remembering**: `orchestrate lane` gets or makes
  the unit's commitment (owned by the unit, started) and its answer lists the
  unit's open ones, and records the lane's workspace and start commit. Only a
  land event claims: `orchestrate land`, the work tool's pushed land (its
  answer's `pushed` and `landed` metadata, read by an `execute.after` hook), or
  the root's `commitments({ action: "landed", id, head })` for a land by hand;
  each claims the head it merged for the commitment whose lane that workspace
  is. Status, the queue check and `list` only read; a status pass lands a
  claimed head once git has it on the default branch. A lane removed with no
  land is listed orphaned, its line naming the calls that resolve it.
- **Where it is said**: `orchestrate status` and every `land` answer end with
  the record's section (counts by standing, at most ten ids a listed standing,
  owner-sourced first, and the `list` call for the rest), and the queue
  check's ask carries it for a root that runs units or wrote to the record. A
  record of held commitments says nothing.
- **A host with no plugin** calls the same handlers through the CLI:
  `bun cmd/orchestrate/record.ts <action> --json '<fields>' [--file <db>]`
  (`list`, `history` and `export` open the file read-only; `import --json
  '{"from":"<copy of register.db>","map":"ergo-register"}'` is idempotent).

`cmd/orchestrate/record-model.sim.test.ts` holds the SQLite store to a
reference model over generated runs with restarts and over every caller,
operation, state, reason class, pointer kind and existence (nine broken
stores go red),
`commitments.sim.test.ts` the tools through the plugin, and
`scripts/no-prose-state.test.ts` keeps every regular expression in
orchestrate, status and the skill's scripts on an allow list each unit of the
program shrinks.

## agy workers

`mods/acp-agent` runs agy (the Antigravity CLI) as a worker over the Agent
Client Protocol; its plugin is `cmd/acp-agent`. On a fork that offers the
external agent seam (`ctx.agent.external`), the plugin registers the agent
`agy`: `subagent({ agent: "agy", description, prompt })` makes a child session
like any subagent's (its row, stop, follow-ups by `sessionID`, the
`<background-result kind="subagent">` letter), and each turn of that child runs
on the plugin: one agy conversation per child, kept for its next turn, its
`agent_message_chunk`s streamed as the child's reply, a stop sending
`session/cancel` and ending its process group. A hold (below) is the step's
routing hold, published before any text, never an error. This is the one way
to start an agy worker: the plugin offers no tool of its own, and on a host
without the seam it starts none.

- **Every role.** Orchestrate takes an agy worker as any role: an
  implementor or verifier start on agent `agy` is read by its description
  (`implementor <unit> r<N> — … (lane: …)`, `verifier <batch> r<N>`) as that
  step, opened with that step's protocol, its unit moved and its hand-back
  line (a verifier's verdict too) taken as a Claude step's. A `planner <unit>
  r<N> — <purpose>` start is a planning unit: outside the unit machine (no
  lane, receipts, ready, land or verify), its product the file its brief
  names. An agy start never waits on the Claude pool's pace; the plugin's
  holds govern it.

- **Its one tool.** At load the plugin writes the worker's agy home (the
  state folder's `opencode-acp-agent`): the agent `ergo-worker` with the
  worker prompt, and one MCP server, the bridge (`cmd/acp-agent/bridge.ts`),
  whose one tool is `cell`. A cell call goes through a file spool to the
  plugin, which runs it with the kernel tool in the worker's child session,
  after the Sabbath check and the guard's judge (`mods/guard/judge.ts`).
- **Usage.** Each turn's tokens and model are counted by us and kept in the
  plugin's storage; agy's tier comes from `session/new`, and an exhausted
  turn's reset time from its outcome. The pool report shows one
  line: the turns and tokens since the last known reset, the tier,
  and "out until <time>" when exhausted. ACP gives no share used, so the line
  says "share not reported by ACP" and never a percent.
- **Pace.** A start is held, never refused, during the Sabbath, while agy is
  out of quota, and past four running workers; it starts when the hold
  clears. A worker goes to a login whose usage was read fresh and has room,
  the one furthest under the pool's even weekly line first; to a login whose
  usage is not known (never read, or its last read failed) only when no read
  login has room; never to a signed-out or used-up one. A running worker whose turn runs out of quota waits for the reset,
  then goes on.
- **Nothing leaks.** Each worker's agy runs in its own process group, ended
  on finish, stop and server stop. Each group is also kept in the plugin's
  storage with its leader's start time, so a group a crashed server left is
  ended at the next load, by the wake registry's process contract.

`tests/agy-subagent.test.ts` (`scenarios/agy-subagent.ts`) drives
`subagent({ agent: "agy" })` in real OpenCode on a fork with the seam, with a
fake agy (`scenarios/fake-agy.ts`).

## Pool

`mods/pool` pools a provider's OAuth logins; its plugin is `cmd/pool`. It chooses the login each
request goes out on, holds a login its provider refuses, and turns a refused
primary request into an immediate retry on another login. Its options are
`providers`, `sweepMinutes`, `cacheLifeMs`, `sources` and `refreshOutageMinutes`. An absent option takes its
default. A malformed one stops the plugin at setup, with a message that
names it. Other mods read it over its `dotfiles-opencode.pool` RPC
(`status.ts`, `@dotfiles/opencode-pool/status`): orchestrate asks `pace`, and the `/pool`
pane draws `status`, and the sidebar asks `session` for the login a session
is on (or would go out on next), by its label, and `alerts` for the login store's lost logins
and failing refreshes.

If a stored hold cannot be read, only that login is held; other logins keep
serving. The pool keeps the original record beside its recovery time and
rechecks with authenticated usage. A readable end is capped at seven days.
Without a readable end, a known rate limit uses the usual five minutes;
usage limits and sign-in are checked against fresh provider evidence. An
unknown kind with no readable end gets 60 seconds. If usage cannot reveal
that refusal, the next request may get one 429 with no spend; the ordinary
429 path holds the login again rather than sending a retry loop. A temporary
gap in a login listing does not erase its unexpired hold.

A store login is lost while its file holds a refresh token the token endpoint
refused; `alerts` names it with the slot file to sign it in to again. A
login store's refreshes are failing when every one has failed for
`refreshOutageMinutes` (default 10), a paused trade included; `alerts` names
how long, how many tries and what the endpoint last said. A successful
refresh ends both (`alerts.ts`, `store/store.ts`).

A prompt cache is per login, so a session moved to another login writes its
whole prompt again. While a session's cache lives (from its newest request
or priced step, for its agent's own `request.settings.cacheTTL` when it sets
one, such as the roles' 5 minutes, else `cacheLifeMs`: default 5 minutes, and
`daily` sets it from the TTL it gives Claude), its next run stays on that
login. It leaves only
when the login is held: a quota window at its share does not move it, since
the login still serves until it refuses, and a move writes the whole prompt
again (the ledger, 2026-11-08: a session left a login at 94% of its 5-hour
window 80 s after its last request and wrote 198k tokens again). Room, load,
live sessions and pace place only a run whose cache is gone.

An agent's own lifetime shorter than `cacheLifeMs` (the roles' 5 minutes)
pays only while its session's requests follow each other closely. A session
that comes back after its own lifetime but within `cacheLifeMs` (a long shell
command, a wait, a role resumed) has outlived it: from the request that came
back on, which writes its prompt again anyway, the pool gives it `cacheLifeMs`
for as long as each request follows the last within it (`requestCache` in
`accounts.ts`). While a cache lives, a request asks for the lifetime it was
written for: Anthropic keeps a cache per lifetime, and a request that raised
five minutes to an hour within the five minutes read none of it (13 of 13 in
the ledger, 2026-11). The pool names that lifetime on
the request (`x-opencode-cache-ttl: 1h`), and the auth plugin strips the
header and writes it on every cache breakpoint of the body. A session's cache
mark is kept at least `cacheLifeMs` (`markKept`), so the pool knows the
session when it comes back. Over 43 hours of role steps this saved about $19
of $538 on the Mac and $189 of $898 on the workbox against five minutes
throughout; an hour throughout saved $177 on the workbox and cost $43 on the
Mac.

A fork (`session.fork`, as `/btw` makes) sends its source's cache key, so
its first request reads the source's cache on the login that holds it. A
session with no cache of its own goes where its fork source's cache lives
(`cmd/pool/server.ts` reads the session's `fork`; `rank`'s `cacheOf`).

The model, in the domain files at `mods/pool`'s root:

- Facts: `LoginsListed`, `RequestPlaced`, `RequestRefused` (with its hold),
  `ReadingTaken` (with the hold it sets, if any), `HoldCleared` (a reset
  claimed, or a reading taken after a usage-limit hold that shows room and no
  refusal: a late reading from before a claim never keeps the claimed login
  held), `StepRecorded` (a priced step), `RunReleased` and `LedgerPruned`.
- Commands: `ListLogins`, `PlaceRequest`, `RefuseRequest`, `TakeReading`,
  `ClearHold`, `RecordStep`, `ReleaseRun` and `PruneLedger`. Each one is decided only
  from the pool's state, its input and the clock.
- Rejections: `NoAccount` (a request on a pool that lists no login). The
  plugin then names no login on the request.
- Aggregate: `AccountPool`, keyed by its integration (`PoolId`), with its
  commands, facts and rejection in `account-pool.ts`. Every command goes
  through its `decide`; `model.ts` holds the handlers.
- Values: placement ranking (`placement.ts`), holds, failover and each
  account's status (`accounts.ts`), quota readings and the quota RPC's
  contract (`quota.ts`), pace admission (`pace.ts`) and the pool's own RPC
  (`status.ts`).
- Contracts: the integration's logins and a login store's (`Logins`), the
  auth plugin's quota RPC (`Quota`) and the ledger in the plugin's storage
  (`Ledger`), each a `Context.Service` in `service.ts`, with what every
  implementation owes in `laws.ts`. OpenCode runs a copy of the plugin per
  location on one storage, so a cache mark one copy prunes is removed only
  while the stored mark is the one it saw expire: the copy serving the session
  may have written a newer one, which a restart reads back. `opencode/` implements them over the
  plugin's integration, RPC and storage; `memory/` holds the in-memory
  ones the seam tests use. `store/store.ts` reads and refreshes the login
  store in place (one JSON slot file per label, under
  `<dir>/.slots/anthropic/`, a sign-in owned by the store when its metadata
  names an `owner`), under the store's SQLite lock
  (`<dir>/.locks/anthropic.lock.db`), byte-compatible with the files on
  disk. A login is `store:<label>`; its id had the legacy prefix in
  `legacy-ids.ts` before the store's rename: the plugin rewrites the old ids in its storage once at
  start (`opencode/migrate.ts`), and the limit file at its next write
  (`legacy-ids.ts`). It
  refreshes a token five minutes (plus up to two, fixed per label) before
  it expires, serves a still-good token when the refresh cannot happen
  now, spaces trades from one store three seconds apart, and gives the
  usage sweep a read that never refreshes (`peek`). A login whose refresh
  token was refused is signed in again with `bun opencode/cmd/pool/signin.ts
  [label [--email <address>]]` (from the dotfiles checkout, on each host; no
  gent): it lists the accounts that need it by email and writes each new
  sign-in through the store. Each login is tied to its email: a label is
  signed in as the account `--email` names, else the one it records, never
  blind; a grant naming another account or none writes nothing, and so does
  one for an account another label holds (one account, one label). The
  listing marks a label whose email is not recorded, to be signed in again
  with `--email`: the store cannot learn it from a read it already makes.

The aggregate stores folded state, not events: no one reads its history.
The ledger keeps its holds, readings and session caches under
`<pool>/hold/<id>`, `<pool>/reading/<id>` and `<pool>/cache/<session>`, and
its priced steps, like the limit tally's requests, in chunks of up to 200
(`chunk/step/<pool>/<writer>/<seq>`, `chunk/use/<writer>/<seq>`,
`opencode/chunks.ts`), so a new process starts where the last one stopped
and reads a week of steps in a few thousand keys, not ~350k. Each process
writes under a writer of its own, and its copies of the plugin share one
store; a step or request two writers both hold counts once. A key per step
or request (`<pool>/step/<at>/<session>`, `limits/use/<message>`), as an
older pool kept them, is read too and folded into chunks in the background. A ledger from before caches were kept restores none. Decisions read Effect's `Clock`; the seam tests move it with
`TestClock`.

### Interim hold wake (`hold-wake`)

A held primary request that no Step holds still ends its turn in error: on a
host without a typed Step (pin `c6664062`), and on one with it (fork
`24dca3c1`) for a signed provider (Anthropic), whose placement the pool does not
yet defer on the Step (`pool-hold-latch` does). A row held on a Step (it names a
`stepID`) is the host's and is never woken here. For a subagent (a session
with a `parentID`), the pool appends `This session resumes by itself then, unless it is stopped first.`
to the refusal message and stores the request's `model` and the `parentID` on
`held-send/<sessionID>` (`mods/pool/hold-wake.ts`). A row is one hold that ended
one turn: its `retryAt` is the time that hold named and never changes, and the
wake's message id is built from the session and that time, so every attempt,
pool copy, process and restart delivers the same id, which the host admits
once. Each pool copy reads the rows at its start, then sleeps until the earliest
one is due or a new row is written here (no timer while there are none). A row
another server process on the same store wrote, whether that process still runs
or stopped for good, is found by the next sweep (`sweepMinutes`, 10 by default):
the sweep's held-send cleanup reads every row already and rings this copy's
wake when one still waits on the pool, so a row is found within one sweep
(with `sweepMinutes: 0`, only at start and on this copy's own writes).

At a row's time the wake asks, once, the question the child's own held request
would ask then, as an existing request and as a pure read. For a signed pool
(Anthropic) that is `admissionQuote` (`mods/pool/model.ts`): the same evidence
step and decision the request's admission runs, with no launch forecast and no
fleet start counted against it, recording no reset wait, no held-work entry in
the reset review, no latest asker, no reservation and no claim. For an
OpenAI-style provider it is that request's own gate, the known hold and then the
send, never the dispatch pace, which its request is never asked. Still held, the
row takes a `recheckAt` and nothing is sent; admitted, it delivers the wake
(`The pool hold that ended your last turn has opened. If a newer task came with this notice, do that task instead; …`)
and only then records `wokenAt`.

What the parent read stays true until the pool tells it otherwise. A failed or
unanswered delivery (60 s at most), or a host that cannot say what the session
is, is counted on the row (`wakeFailures`) and tried again after 30 s, doubling
to 10 minutes and staying there for as long as the row lives, each logged; a
reload or a stop between the delivery and its mark leaves the row due, and the
next look delivers the same id again. The pool stops only for a reason it can
know: a child the host says no longer exists is never woken, and its parent is
told once, with one stable id (`The pool will not wake it: the subagent … no
longer exists …`), then `toldAt` is recorded. A row of the wake's kind that no
longer decodes is rebuilt once (written only over the damaged value, so one
rebuild wins across processes) and goes on the same way. Roots and rows the
installed pool wrote (no `model`: their parents never read "resumes by itself")
are never woken. A stopped child is not woken (the host keeps the notice for its
next task, whose words win). The `pool-hold-latch` unit deletes this interim
once the host holds the Step.

### Rate-limit resets

The pool spends the usage-limit resets its accounts hold on its own: the
owner approved every reset in hand ahead of time (2026-11-15), so it never
asks whether to claim one. One pure rule decides (`claim-rule.ts`
`decideClaim`), on each review of a pool with fresh readings (`resets.ts`).

Each account owns its weekly cadence and is paced toward 99% use before its
reset, with five points of launch leeway. The optional 5-hour limit and
Fable's separate weekly limit still bind. Fresh, approved Anthropic credits
that empty the shared week add what a claim at the stop gives back (99% of the
week each) to the pacing target; every usable count contributes. A Fable reset
adds nothing: it gives back only what Fable spent, so pacing every model on it
would spend into a hole the reset does not clear. Nor does any credit in the
last 30 minutes before the week resets by itself, when no claim is made.
An expiry also moves the exhaustion target to six hours before that credit
expires. Scheduling accelerates existing quota; it cannot bypass a quota or
count an unobserved refund. Stale stock or a stale shared week adds no capacity.
OpenAI credits add no projected weekly capacity because they restart the week.
Burn forecasts remain advisory and do not authorize an ordinary redemption.

Each usage window, the 5-hour and the weekly one on either provider, is in
one of three states (`mods/pool/quota.ts` `WindowReading`):

- **Reported**: its use and reset were read. Only a reported window holds an
  account or paces it, until its own reset.
- **Absent**: the provider's successful usage answer says the account has no
  such window: Anthropic's `five_hour: null` or `seven_day: null` (Ultra
  accounts lost their 5-hour limit on 2026-11-24), a ChatGPT answer whose
  two window slots hold no window of that length (a weekly-only plan). It
  imposes nothing; it is read again within 30 minutes like any window. A
  weekly-only account is paced on its week; an account with no week has
  nothing to pace against and takes a start past the others' even line; one
  with neither is admitted, its status saying it reports no usage windows.
- **Unknown**: not read yet, a failed read, a missing field, or a shape the
  reader does not know (named in the reading's `unrecognised` and the
  status). It is never absent and never room by itself: a login waits for
  one successful usage read in the last 30 minutes, then what that read
  reported binds and the unknown window holds nothing more. A window a
  response's headers leave out keeps its last reported reading until its
  reset. An answer with no tracked window read either way is a failed read,
  logged with its key names only.

A window that goes from reported to absent ends its hold at that read; one
reported again binds at that read. Windows the pool does not know are shown,
never binding; a refusal (a 429) holds whatever the readings say.

Redemption follows these rules:

1. Expiry first: within the last day, redeem on measured exhaustion or at the
   six-hour last call, for any positive restoration, soonest expiry first.
2. Otherwise, with work waiting, refill an exhausted account if the reset
   frees it. Work waiting is work held for want of a login (a start, or a
   running agent's request at its dispatch), or running work when no account
   of the pool has room. Room is a login placement would send work to now:
   no refusal of any kind (sign-in, unauthorized, rate or usage limit, a
   hold, a damaged record), every tracked window read in the last 30 minutes
   or reported absent, no failed usage read since, at least one window
   reported, and nothing spent or at the pace's hold line (`pace.ts`
   `hasRoom`, on placement's own `takesWork`). While another account has
   room, running work alone goes there and no reset is spent (owner law:
   never with no work waiting). Held work stops waiting once a login read
   after it takes it, whichever host's claim freed it. A slow burn does not
   veto a refill.
   Shared weekly exhaustion uses the 99% safety stop; a model's own quota
   uses 100%. Anthropic keeps its weekly deadline. A Fable reset clears its
   own quota and subtracts its reported shared contribution, never a fixed half.
3. OpenAI resets require weekly exhaustion, even if the 5-hour limit is spent;
   redeem promptly with active or held work and pace against the restarted week.
   Both providers wait if the natural weekly reset is within 30 minutes.

One claim runs at a time per account. After success, another claim in the
same cadence needs fresh usage and a new observed inventory generation.
Unchanged stock and retries keep the same request identity. The send rechecks
the rule against the provider's fresh reading under the fleet lease.
After redemption the owner gets one notice with the actual before/after
usage and resets remaining; it asks nothing. A claim is observed once a
reading after it shows a window it was claimed for back (the 5-hour window,
the week, or a model's own week); until then, for at most 30 minutes, it is
pending. A pending observation never supplies refund room or authorizes
another claim on the pool, on that account or any other. A question an older pool
left open is withdrawn.

`resets: { auto: false }` claims nothing on its own; `resets: false` works
none. `pool_push` still caps or shapes spending: a push's approved resets
go for the work it scopes. A claim the pool decided on its own is sent
only once every fleet peer granted the provider's lease; while a peer cannot
be reached it is recorded unsent (`not sent: no agreement, <peer>
unreachable`) and goes again later. `claim-rule.test.ts` holds the rule to
its properties over generated weeks of steady burn, and against the same
weeks with no reset spent. Quint models and trace replay cover admission and
caller-ready reset decisions; `verify-pool-pace` documents their exact bounds.

### Antigravity quota

`mods/pool/antigravity` tracks Antigravity's (agy's) quota groups, Gemini and the
Claude & GPT quota they share, each with its 5-hour and weekly window. It reads
the same way T3 Code does (`antigravityUsageLimits.ts` at 55085df2).

A read happens only when asked: the tool's `read` action or
`bun cmd/pool/antigravity-read.ts`. Plugin start, `pool_push` status and the
`/pool` pane only show the stored reading and its age; no timer reads. All
plugin instances and processes on a host share one state file
(`$XDG_STATE_HOME/opencode-pool/antigravity.json`, no token in it) under a lock.
No read is made within 5 minutes of the last attempt, whoever made it, and
failures back that off further. The lock names its owner, so a holder that
stalled past a takeover saves nothing. A state file that does not decode counts
as an attempt just made and is kept beside it as `.undecodable`. A failure anywhere in this code shows as an
"unknown" row and never stops or delays the pool.

A personal sign-in is read only from the token files of a managed profile, made
as T3 makes one (default
`$XDG_STATE_HOME/opencode-pool/antigravity/profiles/default`; `~/.gemini` is not
read by default). One description in `mods/pool/antigravity/profile.ts` gives
all of it: the layout, `antigravity-acp/settings.json`, the links into
`~/.gemini`, the environment, and the launch `agy acp --gemini-dir <profile>
--app-data-dir antigravity-acp`, with `--login` added for the sign-in.
`bun cmd/pool/antigravity-read.ts --profile-env` makes the profile and prints the
one line that signs agy in on it. T3's BROWSER helper and its TMPDIR are left
out: both are local only and change nothing Google sees, but without the helper
the sign-in may open the default browser. Every agy pane must start on this
profile's launch line, or the token file expires about an hour after sign-in:
nothing refreshes it, and T3 keeps it fresh by running every session on the
profile. agy's interactive TUI, which the orchestrator's panes run, lists
neither flag in `agy --help`. So for it the answer is "pane mode: token path
unknown: reads unavailable", and a read needs a fresh sign-in. A personal
sign-in never reads the keychain. For a business sign-in, the macOS keychain is read
only with the owner's consent (`read` with `consent: true`, or `--consent`), and
one consent buys exactly one attempt, whatever its outcome. The token it gives
is held in memory only, so a restart, an expiry or a 401 means a new consent.

The read itself is `v1internal:retrieveUserQuotaSummary`, then
`fetchAvailableModels`, on Google's daily and production Code Assist hosts.
One header rule covers every request: it sets exactly the header names T3's code
sets (the bearer and Antigravity's user agent on the quota calls, none on the
token refresh), and the runtime adds its own defaults. No request follows a
redirect or sends a trace header (`source.test.ts` pins every request). It runs
on Bun's fetch where T3 runs on Node's, so the TLS handshake and the runtime's
default headers (user agent on the refresh, accept-encoding, connection) can
differ.

A group answers in one of these states:

- limited until a time, from a limit an agy pane printed (recorded with the tool's
  `limit` action, on every group when the pane names none) or from a full window;
- limited, reset unknown, when the limit came with no reset time;
- open, only from a reading with room;
- not measured, when there is no reading and no live limit: usable, but never
  called open;
- unknown, when the reading leaves a window out.

The `antigravity` tool answers `status`, `open`, `record` (alias `limit`), `gate`, `heartbeat`, `release`, `clear` and `read`. The
same rows appear in `pool_push` status, in `orchestrate status` and `land`, in the `/pool` pane (the pool's
`antigravity` RPC method) and from `bun cmd/pool/antigravity-read.ts`. The pool
option `antigravity: false` turns all of this off.

Across a fleet, each host includes its Antigravity record (limit events, latest
reading, attempt floor, readable-sign-in bit and wire-safe reason kind — never a
token, profile path or home directory) in its fleet report, decoded tolerantly
on its own so an unknown future reason, field or garbage payload never drops a
peer's Claude or OpenAI pool data. Every peer report is normalized ONCE at
arrival onto this host's clock (`offset = receivedAt - report.at`, cancelling
peer clock skew of any magnitude or sign; transit delay up to `TRANSIT_BOUND_MS`
= 15 s only shifts normalized times slightly late, erring toward limited) and
clamped ONCE against `receivedAt + MAX_RESET_HORIZON_MS` (7 days + 5 minutes) so
nothing ever re-clamps against rolling `now`. Normalized reports merge as a
commutative, associative, idempotent join-semilattice: the worse live reading
wins, keyed limits take the latest reset (erring toward limited and letting a
newer episode supersede an expired one), Error IDs (`id:*`) stay bounded in
`seenLimitKeys`, and content-hash episode keys (`text:*`) suppress repeats only
while live and are pruned once spent (past reset, cleared, or lifted by a later
reading with room beyond `CLOCK_SKEW_BOUND_MS` = 5 min). When recording a pane
frame that was not printed just now, callers pass `at` (epoch ms on the
recording host's clock; future `at` values are refused) so frames older than
their own reset are ignored.

Only one host in the fleet makes active Google reads: the lowest fresh host id
with a readable sign-in, obeying the 5-minute floor across all hosts' merged
attempts. During a network partition where hosts cannot reach each other, each
side sees the other as stale and elects its own reading host (one reader per
side, matching two independent T3 instances); right after the partition heals,
at most one extra read can land within a single fleet poll interval before the
merged floor converges.

Before starting or resuming an agy pane or worker, the start gate (`gate`) holds
any limited group until its finite reset time (leaving unknown/absent windows
and stale peers without limits unblocked) and enforces a cross-host Gemini
concurrency cap counted from the fleet's live busy set (default 4 per agent and
8 across the fleet, configurable via `antigravity.geminiCap`; a stale peer's
last reported running agents count until its report ages past `BUSY_FRESH_MS`).
A running external agy pane refreshes its busy slot with `heartbeat` (keeping it
counted past `BUSY_MS` = 60 min while still running) and frees it on exit with
`release`.

## Status

`mods/status` draws the `/pool` pane; its plugins are `cmd/status`
(`server.ts` and `tui.tsx`). Its server plugin answers the
`dotfiles-opencode.status` RPC (`status.ts`) with the live
agents from orchestrate's call log and the units of each orchestrate run,
which the orchestrate skill's status script derives. Its options are `log`
and `statusScript`. An absent option takes its default. A malformed one
stops the plugin at setup, with a message that names it. The TUI plugin
registers the pane (`tui/pane.tsx`), which reads the pool's RPC every two
seconds. It keeps the last good reading when a read fails or does not
decode, and it draws the lines `pane.ts` projects (`panelLines`), cut to the
panel's width. It also adds a Pool
section to the session sidebar (`tui/sidebar.tsx`, lines from `sidebar.ts`):
the session's login, its week and 5h use and when each resets, or nothing
when the session's provider is not pooled. The pool's alerts come first in
that section, whatever the provider: `tui/alerts.tsx` asks the pool's
`alerts` every five seconds, and toasts each new one once, for ten seconds,
with an OS notification when the TUI config allows them (`alert.ts` holds
the text).

The model, in the domain files at `mods/status`'s root, has no aggregate,
because status decides nothing. It holds a view, values and contracts:

- View: `AgentCalls` (`agent-calls.ts`), a fold of the call
  log's `call` and `done` lines keyed by session and call id. A call is live
  until it returns `completed` or `error`.
- Values: the status script's table as units (`run-table.ts`), the pane's
  lines (`pane.ts`, drawn from made-up readings in `pane-readings.ts` by its
  tests and by `cmd/status/pool-panel.sim.test.tsx`) and the RPC's shapes
  (`status.ts`).
- Handler: `Status.snapshot` (`model.ts`), which reads both halves on their
  own and names the half it could not read.
- Contracts: the call log (`CallLog`) and the runs with their status
  script tables (`RunTables`), each a `Context.Service` in `service.ts`,
  with what every implementation owes in `laws.ts`. `filestore/` reads the
  call log's JSONL file; `process/` runs `git` and the status script;
  `memory/` holds the in-memory ones the seam test uses.

Status stores nothing. Each RPC call reads the call log and the runs again.

## Queue

`mods/queue` is the agent's live queue; its plugins are `cmd/queue` (`server.ts` and `tui.tsx`). The server plugin adds
the `queue` tool: `set` replaces the calling session's list, `upsert` and
`remove` patch it by id, and the answer is the list as it now stands. An
item has an id, one line of text, a state (`needs-you`, `running`,
`waiting`, `scheduled`, `next`, `done`), an owner (`mine` or `other` with
`who`), an optional `at` (required when scheduled), `detail`, `session`:
the subagent session doing the work, and the links that make the queue a
plan: `after` (the ids it waits on) and `on` (each outcome and what follows
it, an item id or a few words: `{ accepted: "land", changes: "fix-r2" }`).
Queues stored before the links read as items without them. The tool is a direct one, so a kernel
cell calls it as `tools.queue(...)`. Such a call leaves no tool part in the
transcript, so the queue is kept in a store, not read from parts. Its one
option is `dir`, default `$XDG_STATE_HOME/opencode-queue`. A deleted
session's queue goes.

The dock shows nothing of the queue: no Queue tab, no `/queue` command and
no count of the items that need the owner.
`plan.ts`'s projection, one line each, is what the Queue tab drew:

```
! Close old Claude panes · needs you
● Money parsing r1 · running
  on accepted ⇥ ○ Verify money parsing
  on changes  ⇥ fix round 2
│ ○ Verify money parsing · next
│   on accepted ⇥ land + install
○ Merge workers, run daily · next
```

An item that waits on another, or that one of another's outcomes leads to,
nests under it; the rest stand at the left in the board's order. `after …`
names what an item waits on besides the item it is drawn under. Each item is
drawn once, a cycle from its first item.

The TUI plugin appends the Queue section to `sidebar.content`. It is not
installed: `scripts/daily.ts` leaves it out of `cli.json` (the owner found the
section distracting), so the queue is read by the agent and the RPC only. Every two
seconds it reads the route's root session's queue over the
`dotfiles-opencode.queue` RPC (`get({ sessionID })` answers
`{ revision, items }`) and keeps the answer when its revision moved. An
item with a `session` shows that subagent's live state (running, waiting
(a latched one too), blocked, done, failed) as its mark instead of its own state, still one line. The
section shows only the queue's items: a subagent no item names is not drawn
there, and no row carries a subagent's role, update or time; Prime's rows
beneath the composer show the subagents, sidebar open or closed. Done items
stay ten minutes.

A queue goes stale when the agent forgets it, so the server sweeps it
(`fresh.ts`, the rules in `stale.ts`). Every ten minutes (the first pass five
minutes after it starts) it reads this location's root sessions changed in
the last day; an item looks stale when its linked subagent ended (30 minutes
ago or more) or is gone while the item still runs or waits, when a wake or
monitor it names was seen pending and is no more, when it needs the owner and
the session has no open `ask_user_async` question, or when nobody wrote or
restated it for six hours (a dated item counts from its date; one a running
subagent does is never). A session with stale items, or more than 25 open
ones, gets one steered `Queue check` note listing each with why and asking
the agent to set it done, remove it or restate it: it wakes an idle session
and waits for a busy one's next turn. One note an hour per session at most,
the same ask again only after six hours, three notes a pass. The sweep never
changes a queue. The store keeps when each item was last written or restated
(`touched`); an upsert of an item as it stands marks it checked without a new
revision, and the RPC answers without the times. The host's facts come
through `opencode/host.ts`: the session list, `session.get`, the wakes'
`pending` and the questions' `open` RPCs.

The model, in the domain files at `mods/queue`'s root:

- Aggregate: `Queue` (`queue.ts`), deciding `SetQueue` and `PatchQueue` into
  `QueueChanged` with the list it leads to, or refusing with `InvalidItem`,
  `UnknownState`, `DuplicateItem`, `UnknownItem` or `UnclearChange`. A change
  that leaves the list as it is records nothing.
- Values: an item and its checks (`item.ts`), the board the sidebar draws
  (`board.ts`), the plan (`plan.ts`), the dock's count of what needs the
  owner, the tool's text (`description.ts`).
- Handler: `QueueModel` (`model.ts`), which serializes a session's changes and
  stores the folded list with the next revision.
- Contract: `QueueStore` in `service.ts`, with what every implementation owes
  in `laws.ts`. `filestore/` keeps a JSON file per session, written whole;
  `memory/` holds the one the seam test uses.
- `opencode/subagents.ts` maps the shared subagent rows
  (`@dotfiles/opencode-subagents`: `read` from the TUI's data, then its rows)
  to each session's live state, every row kept so a linked item outlives the
  shared linger.

## Git

`mods/git`'s plugins are `cmd/git` (`server.ts`
and `tui.tsx`). The TUI plugin adds a Git section to the session sidebar
(`tui/sidebar.tsx`, lines from `sidebar.ts`):

```
Git
main · ↑1 ↓2 origin/main
3 files +40 −12
#123 Title · open · checks ✓ · review required
```

It reads when it mounts, when a step of the session ends and every 10
seconds. A directory in no checkout has no section. A checkout git could not
read is one muted note. The pull request row needs `gh`. Without `gh`, with
`gh` signed out, or with no GitHub remote, there is no row. `/git` opens a
pane (`tui/pane.tsx`, rows from `pane.ts`) that lists the changed files and
the pull request. In the pane, ↑ and ↓ pick a file. Enter hands the terminal
to `hunk diff --watch <base> -- <path>`, or to `git --paginate diff` when
hunk is not on PATH, and the pane says so. The plugin API has no handover,
so the pane suspends the renderer, runs the command and resumes, as
OpenCode's external editor does.

The server plugin answers the `dotfiles-opencode.git` RPC (`git.ts`):
`checkout`, `pullRequest` and `review`, each for one session. It reads the
session's directory from OpenCode on every call, so a session that moves is
read where it is. The RPC model has no aggregate:

- Values: the checkout (`checkout.ts`), parsed from `git status
  --porcelain=v2 --branch -z` and `git diff --numstat -z` against `HEAD`, or
  the empty tree on an unborn branch, with untracked files counted up to 200
  files of 512 KiB each. Also the pull request (`pull-request.ts`) from
  `gh pr view --json`, and the review command (`review.ts`).
- Handler: `Git` (`model.ts`). It keeps `gh`'s answers by the checkout's
  root, branch, upstream and ahead and behind counts, for 60 seconds, or 30
  seconds after a failure. It does not ask again when `gh` is missing.
- Contracts: `SessionDirectories`, `Checkouts`, `PullRequests` and
  `Programs` in `service.ts`, with their laws in `laws.ts`. `opencode/`
  asks the host. `process/` runs git with no optional locks and no index
  refresh, so a read never takes the agent's `index.lock`. It also runs `gh`
  and looks up programs on PATH.

### The pr tool

The server plugin also offers `pr`, a direct tool (`pr.ts`, handlers in
`pulls.ts`), so an agent never polls GitHub with `gh`, `sleep` or a monitor:

- `status`: per request (default: the session's branch's), the head, its
  checks grouped fail, pending, pass and cancelled, each failing Actions job
  with its failing tests and a log excerpt (`failure.ts`, at most 3 logs),
  the review decision, the latest reviews, unresolved threads, requested
  reviewers and mergeability (`report.ts`). A cancelled run is not a failure.
- `watch` (`until` green, reviewed or changed; a `note`), `unwatch`, `list`:
  a watch is the `PrWatch` aggregate (`watch.ts`). Its notice is a steered
  synthetic message, a `◈` row that wakes the session. `green` tells each
  failure and goes on, and ends when the checks pass; any watch ends on a
  merge or a close. Checks are told only when they settle (pass or fail):
  checks starting again after a push, or going back to none, stay silent.
- `create`: `gh pr create` for the session's branch, asking the configured
  reviewers of the repository's owner (`biteinc`: andrewgoupil, antwandaher,
  narminmolina) unless `reviewers` says otherwise.

Once a session family used the tool on a repository, its default branch is
followed for a week, and the family's root hears for a day when it turns red
(once per red spell, with the failing jobs) and green again (the
`DefaultBranch` aggregate, `branch.ts`).

The watcher is per machine. Every directory's plugin in the server process
registers, and the first one alive ticks every `intervalSeconds`. Watches and
followed repositories live in the plugin storage, which every directory
shares and a restart keeps (`opencode/watch-store.ts`). A tick probes each
repository with conditional REST requests, which cost no rate limit when
nothing moved. On a change, or every `refreshSeconds`, it reads all the
repository's watched requests and its default branch in one GraphQL call
(`process/github.ts`). There is no webhook source: the tokens on both
machines lack `admin:repo_hook`. `Pulls.poke(repo)` is the seam a push
source would call.

Options, all optional: `intervalSeconds` (60), `refreshSeconds` (300),
`follow` (repositories always followed; none), `reviewers` (owner or
`owner/name` → logins). `tests/pr.test.ts` runs `scenarios/pr.ts` with a
stand-in `gh` (`process/fake-gh.ts`).

## Btw

`mods/btw`'s plugin is `cmd/btw` (`tui.tsx`, with no
server half). `/btw <question>` (alias `/side`, or the palette's "Ask on the
side") forks the session on screen as it is now, a running turn included,
and asks the fork the question in the session's panel, beside the
transcript. The session keeps working and its transcript gets nothing:

```
btw: Why is the check slow?

Why is the check slow?
It sleeps on purpose, to hold the session busy.

ask › a follow-up
enter open · ctrl+s bring back · esc close
```

In the pane, Enter asks the line as a follow-up (one at a time, once the
fork has answered); Enter on an empty line opens the fork as the session on
screen; ctrl+s brings the newest answer back into the session once, as a
steered message its model reads at its next step (an idle session wakes on
it), drawn as one notice row (`◈ btw · <question>`); Esc closes the pane.
`/btw` alone opens the session's last fork again (Enter picks it from the
slash list, a second Enter runs it); `/btw <question>` always forks afresh.

The fork is an OpenCode session of its own, titled `btw: <question>`, kept
like any other. It copies the session's history, so its request is the
session's request with a hidden note (what the fork is, and that an
unanswered request above is not its work) and the question after it, with
the session's cache key: it reads the session's prompt cache, and with the
pool on, it goes out on the login that holds it. The note goes with the
fork's first question only.

The pane reads the fork from the server's message list
(`opencode/readings.ts`), when it opens, after each question, and a moment
after each host event about the fork while it is open. The TUI's own
message cache keeps only the sessions it retains (on screen, in tabs, viewed
last) and evicts a fork's. The fork's built-in `/btw` (`opencode.btw`, an
ephemeral answer in a dialog) is off: `daily` and gamut list
`-opencode.btw` in `cli.json`.

The model, in the domain files at `mods/btw`'s root:

- Commands: `RecordFork`, `FollowUp` and `BringBack`; facts `ForkOpened`,
  `FollowUpAsked` and `ReplyBroughtBack`; rejections `NoFork`, `ForkBusy`,
  `NoReply`, `AlreadyBroughtBack`, `QuestionEmpty` and `QuestionTooLong`.
- Aggregate: `SideQuestion` (`side-question.ts`), one per session: the fork
  its `/btw` opened last and the replies brought back from it. `model.ts`
  holds the handlers (`Btw`: `ask`, `followUp`, `bringBack`, `read`).
- Values: the question, its note and the fork's name (`question.ts`), the
  fork's own turns (`turns.ts`: its messages made after it), the pane's rows
  and hints (`pane.ts`) and the bring-back message (`bring-back.ts`).
- Contracts: the host's sessions (`Forks`), what a fork reads as
  (`ForkReadings`) and where each side question is kept (`SideQuestions`),
  in `service.ts` with their laws in `laws.ts`. `opencode/` implements them
  over the TUI plugin's client, session status and durable storage (key
  `side-questions`, the last 200 sessions); `memory/` holds the ones the
  tests use. `tui/` is the controller and the pane.

The note is a hidden synthetic message, not part of the prompt;
the bring-back carries the question and the answer, since OpenCode has no
tool that reads another session; the pane is the host's session panel, not
a dock. `tests/btw.test.ts` runs `scenarios/btw.ts`.

## Skills

`mods/skills` adds `$` skill mentions; its plugins are
`cmd/skills` (`server.ts` and `tui.tsx`). Typing `$` at the start of a word
in the composer opens a popup of the skills, beside `/` for commands and `@`
for files, which stay as they were. Typing filters it, and Enter inserts
`$<id>` and attaches the skill, as an `@` mention of it does:

```
$deploy Ship to production                                       global
$review Review this project's change                              local
$review:global Review any change, the user's way      global · shadowed
$
```

Skills have two tiers. A local skill is the project's: a
`.opencode/skills`, `.opencode/skill`, `.claude/skills` or `.agents/skills`
folder in the working directory or a parent. A global skill is the user's:
OpenCode's config directory, `~/.claude/skills`, `~/.agents/skills`. When
both hold one id, the local copy wins `$<id>` and the global one stays
reachable as `$<id>:global` (`$<id>:local` names the local one); the popup
lists both, the global one marked shadowed. The skill tool loads either
copy by `<id>:local` or `<id>:global`. A skill a plugin, a URL or a
configured path adds shows without a tier.

On send, each `$<id>`, `$<id>:local` or `$<id>:global` token that names a
skill attaches it, so the turn carries its instructions without a skill
tool call; picking from the popup and typing the token out do the same. The
token stays in the text. A `$` inside a word (`a$b`), before a digit (`$5`),
inside a code span or a fenced block, or before a name no skill has, stays
plain text.

How it is built:

- Rules, Effect-free so the TUI reads them too: `mention.ts` finds the
  tokens, `tier.ts` the tiers and what to register for an id both hold,
  `catalog.ts` the popup's entries and rows, what a token resolves to and
  the skills RPC (`SKILLS`, `catalog`).
- `model.ts` (`SkillsModel`) holds the latest scan and answers the catalog,
  the registry edits and the attachments; the scan is the `SkillFiles`
  contract in `service.ts` (laws in `laws.ts`), implemented in
  `filesystem/skill-files.ts` by OpenCode's discovery rules.
- The server registers a skill transform (`<id>:local`, `<id>:global`, and
  the local copy under `<id>`), a `prompt` hook that attaches the tokens'
  skills, and the RPC; `skill.updated` rescans. The TUI asks the RPC for the
  catalog, because only the server knows the user's folders.
- The popup needs the fork's `ui.autocomplete` (a plugin trigger in the
  composer). Without it there is no popup; typed tokens still attach.

The skill comes in the prompt as an attachment rather than an
instruction to call the skill tool. OpenCode keeps one skill per id and which
copy holds a plain id two of them share depends on the order its skill
plugins register, so the plain id is held for the local copy only when this
plugin's transform runs last; `$<id>` itself always attaches `<id>:local`.
`tests/skills.test.ts` runs `scenarios/skills.ts`.

## Recover

`cmd/recover` is a TUI plugin that returns a session whose directory is gone
(a removed workspace or worktree) to where it was before. When the session on
screen is idle and its directory no longer exists, it reads the session's
location-switched messages (every applied move appends one, naming where the
session went and where it left; the oldest one's previous location is where
the session was made), newest first, and moves the session to the newest of
those locations that still exists, through the same `session.move` route the
host's "Choose directory" calls. A toast says so:

```
Moved to ~/Developer/repo: ~/.work/repo/feature no longer exists
```

With no such location, the host's own "Session location unavailable" prompt
stays. A failed read or move toasts `Failed to return session` and leaves the
prompt. A directory that exists is looked at again on the next visit; a
missing one is tried once per session and directory. The host draws its
prompt for the moment before the move lands. The TUI checks the directories
on its own machine, as `daily` runs it beside its server.

The model (the domain files at the root of `mods/recover`): `recover.ts`
picks the location (`recoverTarget`) and words the toast, and `model.ts`'s
`recover` reads and moves through the contracts in `service.ts`: `Sessions`
(`opencode/`: the TUI client's message list and move) and `Directories`
(`filesystem/`, with its laws in `laws.ts`); `memory/` holds the world the
model's test runs on. `tests/recover.test.ts` runs `scenarios/recover.ts`:
a session moved into a folder that is then removed goes back where it was
made when the TUI opens it.

## Escape

`cmd/escape` is a TUI plugin (and a small server one, see Waiting prompts as
one) that makes one Escape on a busy session stop
its run, taking back the prompt just sent. Within the grace (5 s after the
session's newest prompt with text was sent), Escape with an empty composer
stops the run, reverts the session to before the prompt and puts its text
back in the composer: it runs the host's own `session.undo`. Past the grace,
with a draft in the composer or with no editor focused, it interrupts
(`session.interrupt` with `resume`), and the prompt and its partial answer
stay. A prompt still waiting in the session's inbox (queued, or a steer the
model has not read) comes back to the composer whatever the grace, with
every other prompt waiting there (one text, oldest first, a newline between,
attachments and all; see Waiting prompts as one), appended to any draft, and
the turn it waited behind is interrupted in the same press
(without `resume`, so the inbox is not resumed ahead of the take-back): a
prompt sent while the model works is never dropped, and the run never keeps
going behind it. When the taken-back run called a shell, a toast says
`Cancelled; shell commands it ran are not undone`: a revert restores files,
not what a command did outside them.

A press never goes unanswered. A refused interrupt is a toast with the
client's error (`Could not interrupt: …`); a turn not stopped 5 s after the
press (`STOP_MS`: the server never said it ended and the session still runs),
or a pending prompt still queued, is a toast that the server has not stopped
it (`Still running 5 s after Escape: the server has not stopped it (is it
reachable?)`), which is what a stalled or 503-ing server looks like. The next
turn, which resumed steers or Ctrl+Enter's sent prompts start at once, is not
the turn the press stopped, so it is no toast (`hung` in `escape.ts`). The
host's own `Connection lost…` overlay covers a dropped event stream. A draft is never replaced: a sent prompt is taken back only
into an empty composer. A permission request or a question keeps its own
Escape, an idle session's Escape is the host's, and a second Escape for the
prompt being taken back does nothing for 10 s but say
`Still taking the prompt back`. Escape is layered: what holds the keys (Prime's
dock with its caret, the host's composer panel, a dialog, the autocomplete)
owns it and only gives the keys back. With Prime, a
subagent's view opens on its prompt, the composer panel closed (the fork's
layout `composer.subagentPicker: "closed"`; without it the view opens on the
Subagents picker, which the first Escape puts away), the subagent still
running, so a message sent there steers that subagent (as its own agent; ↓ on
the empty prompt gives the dock the keys). Escape,
nothing open, goes back to the parent session (the host's `session.parent`;
Prime's ↑ on the empty prompt does the same) and never interrupts the subagent: it keeps running, and a message sent
to it still reaches it when its turn takes it. Ctrl+Enter is what interrupts
a subagent, from its view, and sends at once. Its one option is `grace`, in milliseconds (default 5000; 0
always interrupts). An absent option takes its default. The grace is timed from when the prompt was sent, so a prompt another client
sent to the session in the last 5 s can be taken back too.

The decision is `decide` in `mods/escape/escape.ts`, over the view
`opencode/view.ts` reads from the TUI's data; `cmd/escape/setup.ts` adds one
keymap layer on Escape (the base mode at priority 1, above the host's
`session.interrupt` and below the composer's own Escape layers such as shell
mode or a plugin panel; none in a panel's mode, so an open panel owns the
key) and acts. The fork's composer panel takes `onDismiss` for Escape, so in
a subagent's view it hides the picker instead of going to the parent.
`tests/prime-escape.test.ts` runs `scenarios/prime-escape.ts`;
`tests/escape-states.test.ts` runs `scenarios/escape-states.ts` once per
state (a steer or a queued prompt sent while the model works, a running
shell call, a draft, a stalled link to the server);
`tests/escape-subagent.test.ts` runs `scenarios/escape-subagent.ts` for the
layering in a running subagent's view (opened on its prompt, a steer sent, back
to the parent with the subagent running and the steer reaching it, then
Ctrl+Enter in the subagent's view interrupting it and sending).

### Ctrl+Enter: interrupt and send

On a busy session, Ctrl+Enter interrupts the turn and sends what waits as
the next turn: the draft in the composer, then every prompt still waiting
in the inbox (steers and prompts queued for after the turn), oldest first,
each exactly once. With an empty composer and nothing waiting it does
nothing: it never interrupts alone (Escape does that). On an idle session
it submits, as Enter. A permission or question, a subagent's view and a
screen with no editor focused keep the key. The interrupt is the one Escape
sends, so a running shell call or kernel cell stops (`· cancelled`) and a
shell already moved to the background keeps running.

The order is what keeps a prompt from being lost to the turn the
interrupt kills or sent twice. A draft goes to the queue first, through the
host's own `prompt.queue` (attachments and all): a queued prompt is parked,
and a stopping turn never takes one. The interrupt goes once the server has
admitted it (its `session.inbox.enqueued` event). With only steers waiting,
the interrupt resumes them (`resume`), as one next turn. With queued
prompts it does not resume; once the server has taken it, each queued
prompt moves to the steers (the inbox's `update`), oldest first and one at
a time, and each move rings for the turn after, which starts when the
stopping turn settles and takes every steer then waiting; a move that lands
after it took the first goes in at that turn's next step. The only new
prompt is the draft, sent once by the host; the rest are moves of prompts
already in the inbox, and the server refuses the move of one the session
already took, which is no news (a move that fails for a prompt still
waiting is a toast). A draft the host will not queue (a `!` shell command,
a slash command, editor context) interrupts nothing and says so; a second
press while the first still sends says `Still sending the queued prompts`;
a turn still running 5 s later is the same toast as Escape's.

A terminal tells Ctrl+Enter from Enter only with the kitty keyboard
protocol on, which OpenTUI asks for: Ghostty sends `ESC [13;5u`, and a multiplexer
pane must pass it on as the same bytes to a program that asked for the
protocol (Enter stays `\r`, Shift+Enter `ESC [13;2u`). A terminal without
the protocol (Terminal.app, tmux without `extended-keys`) sends Ctrl+Enter as
a plain Enter, which steers. The fallback chord works in every terminal:
leader (Ctrl+X) then F. Both are one command, `dotfiles.escape.send`
(`send.ts`, the third keymap layer in `cmd/escape/setup.ts`, base mode at
priority 1, above the composer's own Ctrl+Enter newline).
`tests/escape-send.test.ts` runs `scenarios/escape-send.ts` with each chord:
a turn stuck in a shell call, one prompt queued and one in the composer;
the call is cut, the turn reads `■ Interrupted`, both prompts go out after
it, the queued one first, each once in the transcript and in what the model
is sent, and a second press with nothing waiting interrupts nothing.

### Waiting prompts as one

Prompts that wait behind a turn act as one prompt. When a session goes idle
with two or more prompts queued for after the turn (leader+Enter,
`◌ after the turn`), they arrive as one user message: the texts in the order
queued, a newline between, each one's attachments in order (an @mention
keeps its place in its own text). One queued prompt goes out as it was.
Steers (`◌ queued`) keep their own delivery, each its own message at the
next step, and a queued compaction or move still runs where it was queued:
only the prompts before it merge. The server half, `cmd/escape/server.ts`,
answers the fork's `experimental.queue.deliver` session hook, which offers
the queued user prompts at each idle boundary and merges as many as the
plugin takes (the fork's `queue-merge` branch, `SessionInbox.promote`); on a
host without it each queued prompt goes out alone.

Up on the composer's first row, with prompts waiting (queued or steers), takes
them all back into the composer instead of walking the history: one text,
oldest first, a newline between, after any draft (on a new line), with their
attachments; the inbox is empty after and nothing is sent. Escape on a waiting
prompt takes them the same way. With nothing waiting, or with the cursor below
the first row, Up is the host's. The take-back is the fork's
`ui.composer.takeBack` (`packages/tui/src/prompt/take-back.ts`): it reads
each prompt back (its images as bytes, before the cancel releases them),
cancels it, and appends the ones the server cancelled, so a prompt the
session took meanwhile goes out once and is not also in the composer
(`N waiting prompts were not taken back: sent already, or the server did not
answer`). The Up layer is `dotfiles.escape.take`, base mode at priority 2,
above the composer's own history layer, on only while prompts wait
(`firstRow` and the toasts in `mods/escape/take.ts`).
`tests/queue-merge.test.ts` runs `scenarios/queue-merge.ts` per case: three
queued prompts arrive as one message with two newlines; Up on the empty
composer takes the three back as three lines, the queue empty and no request
sent; Escape does the same and interrupts; Up with nothing queued walks the
history.

## Cache

`cmd/cache` is a TUI and a server plugin that show when a request paid again
for a prompt prefix the previous request had cached, why, and what it cost.
In the TUI half, a turn that lost a large prefix (20k tokens or
$0.10) ends on a row such as:

```
◌ cache miss · 48k tokens · $0.17 · expired during a 4s shell call
```

A compaction's summary request belongs to no turn: its row sits under the
compaction's own row, so an idle compaction's miss shows where it happened,
not at the end of the next turn, however much later that comes.

The causes are a model switch; inside the cache lifetime (only on a provider
that writes its cache, such as Anthropic) the pool moving the step to
another login, a compaction (its summary request, or the step after it
re-reading the new summary) or a prefix that changed; and, past the
lifetime, the response itself, a tool call, an approval wait, a pause, a
subagent's report or idle time between turns. The lifetime is the one the
previous request's agent asked for: its own `request.settings.cacheTTL`
(the roles' 5 minutes) over a model or provider `settings.cache.ttl`, as the
auth plugin applies it, else that setting, else 5 minutes for Anthropic and 30
minutes for OpenAI. A provider with neither counts only model switches. A
switch the old model's cache could not have served, on the first step after
a compaction (the summary is new on either model) or past the lifetime, is
the compaction's or the wait's, in the rows, the ledger and the audit alike. A
miss is priced at the cache-write rate for the tokens the request wrote back
and the input rate for the rest, less the read rate it would have paid.

The sidebar shows `Cache 91% · missed $0.42 · expired`: the share of prompt
tokens read from the cache, the sum of every miss for the session and its
subagents, and the cause that cost the most (`expired` for every wait,
`prefix at system[1] ¶4`, `login moved`, `cache lost`, `compaction`, `model
switch`). The rows and the sidebar come from the session's messages and the
location's agents in the TUI, and the login of each step from the pool's
`logins` RPC. Approval waits are seen only while the TUI runs, so a wait from
before it opened reads as the tool call it held up.

The server half (`cmd/cache/server.ts`, loaded by `bun run daily` beside the
other server plugins) keeps the ledger. Its `http.request` hook fingerprints
each primary and compaction request a session sends (`fingerprint.ts`: each
tool, each system paragraph, each message part, hashed; the first words of a
system paragraph, never a message's text), with the pool's login header and
the lifetime the request asks for (its `cache_control` markers' `ttl`, an
OpenAI body's `prompt_cache_options.ttl`, the pool's lifetime header over
both). When the step ends it judges the request against the session's one
before (`request-log.ts`): `first`, `hit`, `uncached`, `model`, `expired`,
`login` (with both logins), `compaction`, `prefix` (the first segment that
changed and about how many tokens in) or `unchanged` (the prompt held and
the cache lost it anyway). A compaction's summary request waits apart from
the step's, for its compaction's end, and is judged against the request before
it went out: with background compaction on, the host writes a summary while
the next step's request is in flight and swaps it in steps later, and each is
billed by its own event. The TUI asks for those causes over the
`dotfiles-opencode.cache` RPC, so a row inside the lifetime reads `prefix
changed at system[1] ¶4, 3k tokens in` or `the cache lost an unchanged
prefix`; without the server half the TUI's own causes stand.

Each judged request is a line of `~/.cache/opencode-cache-ledger/ledger.jsonl`
(options: `dir`, `host`), and the session's newest judged request, its
fingerprint with it, is kept beside it in `last/<sessionID>.json`: a copy of
the plugin that has judged nothing of a session (after a restart, or in
another location) judges its first request against that one, and the line
says `restored`, so a restart names the segment it changed instead of `first`. `bun scripts/cache-ledger.ts [--since 24h] [--host
<name>] [--top 10] [--json] [--file <ledger.jsonl>]...` sums it: cache writes
by cause, by first changed segment, the unexplained part (`login`, `prefix`,
`unchanged`) per host and day, and the costliest session-hours.

`bun scripts/cache-audit.ts [--since 7d] [--host <name>] [--top 10] [--json]
[--static] [--primary build,plan,orchestrator] [--file <ledger.jsonl>]...` audits it for
the weekly dream (`mods/cache/audit.ts`). The north star is the hit rate,
`read / (read + write + uncached)`, overall and per host, agent and model,
with the writes' share of the prompt and of its cost (Anthropic's list
multipliers: read 0.1×, 5-minute write 1.25×, 1-hour write 2×), and the
wasted writes. A break is a request whose read fell against the session's
request before by more than the 1,024-token floor and a fifth of the prompt
both share, found from the tokens, classified first match wins: `model-switch`,
`compaction`, `ttl-expiry` (a gap past the previous request's lifetime),
`login-move`, `ttl-switch` (it asked for another lifetime than the request
before: Anthropic keeps a cache per lifetime), `restart` (the server judged it
first although the ledger holds an earlier request, or against a `restored`
one, with the segment that changed), `tool-set`, `system-prompt` or `message-edit` (by the
first changed segment), else `dropped`. A session's first request is a cold
start: `subagent-first` on an agent outside `--primary` (by default build,
plan and the orchestrator a new root session opens with), else
`session-start`. It ranks the causes and sessions by the tokens written
again, and weighs lifetimes under an hour (the roles' 5 minutes): the hour's
dearer writes against the expiries an hour would have covered. `--static`
holds the setup against the six caching rules and the lifetime fit
(`mods/cache/rules.ts`): probes of our plugins, the fork (`OPENCODE_DEV`) and
the config's model and MCP server names, with the window's breaks as the
evidence, `pass`, `warn` or `fail` per rule with the file responsible.

### Cache clock

The server half sends no request of its own. Its RPC tells when a session's
newest primary request went out and the lifetime its cache was written for
(`clock`), and each one as it goes out (event `sent`). The kernel reads them to
give a session waiting on running calls their status before its cache lapses
(see the kernel's status of running calls), so the session's own next request
is what keeps the cache.

## Guard

`cmd/guard` is a server plugin that refuses a shell command that loses work
for good, as Claude Code's `claude/hooks/guard-destructive.ts` does. It runs
in the tool registry's `execute.before` hook for `shell` (and `bash`), so it
sees a direct call and a kernel cell's `tools.shell`, which the runtime runs
through the same hooks. The model reads the refusal as the tool's error:
`Refused by guard-destructive: <reason>.`

An old-revision run can instead get `Not a refusal: a command-shape rule.
Run it this way and continue:`. The next line is the same command with the
Chrome shim set. The guard only prints that form if it passes the guard.
If the guard hits its path limit without a definitive finding, it instead
says `Cannot tell:` and asks the caller to split the command into parts it can check.

It refuses:

- a recursive `rm` (with or without `-f`) of the root, your home or a
  directory holding it, the directory the command runs in or one above it, a
  `.git` directory, or a repository's root;
- `git reset --hard`;
- a forced `git clean` that also takes directories or ignored files (`-d`,
  `-x`, `-X`), unless it is a dry run.

A force-push passes. Paths resolve against the session's directory, the
call's `workdir` and each `cd` before the command, with `~` and `$HOME`
expanded. It reads every command of a line (after `;`, `&&`, `||`, `|`, a
newline or a subshell), skips `sudo`, `env`, `VAR=1`, `nohup` and `command`
prefixes, takes neither quoted text nor a heredoc body for a command, and reads the script of
`sh -c`, `bash -c` and `eval`. When it cannot
tell where a call runs, or whether a path is a repository, it refuses.

It refuses `work gc` while the work base it runs on has a workspace whose
record still says `creating` and whose folder exists, naming each: gc takes
such a record for a reservation whose maker died and deletes its folder
outright, not to the trash, and a `work new` cut off between its clone and
its activation leaves exactly that over a whole workspace an agent may work
in (2026-11-17: a lane cut off by a plugin reload, then `work gc -older 0s`,
lost an implementor's commits). It reads the registry with `work --json list`
only for such a call (`mods/guard/work-gc.ts`, `process/reservations.ts`), and
refuses when it cannot. The work tool no longer cuts a `work new` or `work rm`
off: an interrupt leaves it to finish.

It refuses a kill by pattern that would reach OpenCode: `pkill`, `killall`
and `kill $(pgrep …)` (with `-f`, `-i`, `-x` read as those tools read them)
whose pattern matches this server's process or one whose name or program
starts with `opencode` (a TUI, another server). It lists the processes with
`ps -A -ww` for such a call only, and refuses when it cannot list them or
cannot read the pattern as a regular expression. `kill -1`, which signals
every process you own, is refused outright. The reason names the
alternative: find the PID you mean (`pgrep -fl <pattern>`, `ps`) and
`kill <pid>`. A kill by PID, signal 0, `pkill -P`/`-F` and a `pgrep` that
only lists pass.

It also refuses a subagent's foreground shell call that opens by sleeping 30
seconds or more (`sleep 60`, `sleep 60 && tail log`, `sleep 1m; gh run
view`; units and summed operands as GNU `sleep` reads them), as
`Refused by guard-sleep: <reason>.`. The reason names the replacement: start what it
waits on with `background: true` and wait on the handle with
`shell({ action: "wait", id, ms })`, or run a check of outside state as a
background `until` loop and wait on that (wake and monitor refuse a
subagent). A root session's sleep runs, a call with `background: true` runs,
and a sleep later in the line or inside a loop is not read. When the host
cannot say whether the session is a subagent, the sleep runs: a sleep loses
nothing. `sleep.ts` holds the rule; `Subagents` (`opencode/`: a session with
a parent) is its contract.

It refuses `git worktree add` in a checkout a workspace can copy, as
`Refused by guard-worktree: <reason>.`: a worktree is a full copy of the checkout, a
workspace a copy-on-write one. A workspace can copy a checkout whose file system clones
(`apfs`, `btrfs`, `xfs`, as `mount` names it), or one a base shares:
the checkout itself, or a source with the same origin, SSH and HTTPS URLs
alike (`workrift sources` on the workbox, so Ergo's checkout on the ext4
home is copied from `/workspaces/ergo`). The reason names the replacement: the
work tool's `create`, or `workrift create <branch>` on the workbox. It reads
the line as the destructive rule does, and `-C`, `--git-dir` and
`--work-tree` move the checkout git works on. `git worktree list`, `remove`,
`prune` and the rest run, so old worktrees can be cleaned up; a worktree in a
checkout no workspace can copy runs. It reads the checkout (`git`, `df -P`,
`mount`) only for such a call, and the bases only off a cloning file
system; when it cannot read either, it refuses. `worktree.ts` holds the rule;
`Checkouts` (`process/`) is its contract.

The model (the domain files at the root of `mods/guard`): `verdict.ts`
decides a command from where it runs and which of its targets are
repositories, `kill.ts` decides a kill from the process table, `sleep.ts` a
subagent's sleep, `worktree.ts` a worktree add from the checkout and the warm
sources, and `shell-line.ts` reads a command line. `model.ts`
asks the contracts in `service.ts`: `RepoRoots` (`filesystem/`: a path
holding `.git`), `Checkouts` (`process/`: `git`, `df`, `mount` and
`workrift sources`), `SessionDirectories` and `Subagents` (`opencode/`),
and `Processes` (`process/`: `ps`), with `memory/` implementations for
tests and the laws in `laws.ts`.

### The shell

Every command OpenCode spawns runs as written, at its caller's niceness, in its
caller's cgroup: the guard registers no shell hook, so no launcher, `nice`,
systemd scope or host lease stands between a call and its process. The host's
admission gate (heavy patterns, a `nice` launcher, a Linux scope, and
`host-admit`'s FIFO of leases) was removed on 2026-11-26: it queued and
deadlocked checks more than it protected the host. What the host has free is
for the orchestrator to read and size by.

`host-admit` stays as a stub so scripts and agents that still type
`host-admit check run … -- CMD` keep working: any form with a `--` runs what
follows it as written and exits with its code, printing nothing of its own;
`host-admit host status --json` answers the host's cores, load, memory and
the disk under the working directory, read now.

Options (all optional; a malformed one stops the plugin and says which):

| Option | Default | Meaning |
| --- | --- | --- |
| `home` | the user's home | the directory `~` and `$HOME` name |

An older config's `heavy`, `nice`, `memoryMax`, `cpuWeight` and
`launchers` are ignored.

The guard does not strip secrets from a command's environment: the shell
calls on record carry no API key to strip (the only `env -u` in them drops
Claude Code's markers).

## Work

The `work` tool makes, lists, removes and lands workspaces: copy-on-write
copies of a repository's base. `cmd/work` is its server plugin, on Ergo's
`work` binary: it adds the tool (a direct tool, so a kernel cell reaches it as
`tools.work`) and takes OpenCode's worktree tools (`opencode_worktree_create`,
`_list`, `_remove`) out of the registry: they make Git worktrees, and on
copy-on-write copies they failed (10 times in 7 sessions on the workbox in a
week). A root session that runs orchestrate units makes and lands its units'
workspaces with the `orchestrate` tool's `lane` and `land` instead (The
orchestrate tool). It keeps `rift` as the tool's alias (and the land's `rifts`
beside `workspaces`), removed with the last of the old backend's code and no
later than 2026-12-06 (`RIFT_ALIAS_REMOVAL`). One input, with an `action`:

- `{ action: "create", branch, name?, source? }` makes a workspace of the base
  the session's directory (or `source`) belongs to, on `branch` (the
  local branch, else `origin/<branch>`, else a new one from the source's
  HEAD; default: the name), named after the branch as `workrift` names it
  (`feat/x` → `feat-x`). It answers the workspace's directory and branch and how
  to move there (`opencode_session_move`); it never moves the session itself. On the
  Mac it runs `work new -branch <branch> <name>` in the base (the workspace
  goes under `.work/<repo>/` beside it); on the workbox, `workrift create <branch>` from the session's
  directory with `WORKRIFT_SOURCE` set, which refreshes the source, imports
  gh stack metadata and names the workspace itself. A copy carries the
  source's uncommitted work (on the Mac, the files tools rewrite in the base:
  `claude/settings.json`, `codex/config.toml`, `skills/.system/**`). On the
  Mac, a workspace this create's `work new` made (its record the one that call
  answered, its folder new) is reset to its HEAD at once, before anything else
  runs in it: tracked files and index, so the source's staged and unstaged
  edits go and its untracked files stay (`mods/work/process/work.ts`
  `cleanStart`). At that moment every difference from HEAD is the source's.
  Nothing else is ever reset: not a workspace a create adopts (one an earlier,
  cut-off create left), not a base, not the workbox's `workrift create`, and
  after the create every uncommitted change is the workspace's own.
- `{ action: "list" }` lists the source's workspaces with their branch and their
  unsaved work (`clean`, or `2 uncommitted, 1 unpushed, 1 stashed`).
- `{ action: "remove", name | path, force? }` moves a workspace to the trash
  (`work rm`; `workrift remove` on the workbox). It refuses a workspace that
  holds work found nowhere else, and names it: uncommitted changes (untracked
  files too), stash entries the base does not also hold (a workspace
  inherits its source's stash), and commits on no remote and in no branch of its
  source, unless `force: true`. It always refuses a base, the workspace the
  session runs in, and a workspace with workspaces of its own. `withChildren: true`
  takes the workspace's own workspaces with it, each still refused while it holds
  unsaved work.
- `{ action: "land", workspaces: ["feat-x", "feat-y"] }` lands the workspaces as one
  batch, as the orchestrator's batch landing does by hand. Each entry names a
  workspace by path (it starts with `/` or `.`), by name, or by its branch: exact
  first (the name, or the branch), then the branch with `/` as `-`
  (`mods/work/find.ts`); an entry two workspaces answer to is refused, naming both
  with their branches. An entry may be `{ path, unit }`: the land lands its
  path, and the orchestrate plugin records it as that unit's. Before touching any, it refuses a base, a workspace off any branch, a workspace with its own
  uncommitted changes (a file the same as in the base does not count)
  and a repository with no gate. Then, in the source's integration workspace
  (`integrate`, made on first use and kept): repair a stale multi-pack index,
  check out origin's newest default branch (dropping any tracked change the
  last gate left, such as a lint fix), merge each workspace's branch in order
  (`git fetch <workspace> <branch>`, `git merge FETCH_HEAD`). A conflict in lock
  files and the repository's generated files alone is settled: the workspace's
  side, installed again and regenerated, committed. Any other conflict aborts
  the merge and stops the batch, naming the workspace and the files. Then install
  each lock file the batch changed (committed when rewritten), and, when
  `rift.regenerate` is set, run it once more after every batch, conflict or
  not: a clean merge can still leave a generated file stale (one workspace
  changed what another's generated file is written from). What it rewrote
  among the generated files and the lock files is committed as one `chore:
  regenerate generated files after landing` (nothing changed, no commit); a
  failing regenerate stops the batch before the gate. Then run the gate
  once, push to the default branch when it still holds origin's newest, fetch
  in each landed workspace and trash it unless the removal rule keeps it (it says
  why). The accept check then runs once, in the background, one at a time
  per plugin, in the integration workspace on everything since the batch's base,
  and, only when it fails, wakes the calling session (a steered
  `session.synthetic`, `lane land: …`) with its counts and failures, to fix
  forward; a green one sends no notice (its log stays): no notice means green. The integration workspace takes
  one batch at a time, its accept check included.

  A repository that lands through pull requests (a team repository, where CI
  on the PR is the merge gate) sets `rift.push` false. Land then merges,
  installs, regenerates and runs the gate (and the accept check, in the
  background) in the integration workspace the same way, but never pushes the
  default branch and never removes a workspace. A conflict reds only its own workspace
  and the others merge on; a red gate or accept check reds every workspace it ran
  on, with its log and failures, for the caller to route to the workspace whose
  diff each failure touches. The answer (or, with an accept check, its wake)
  lists each workspace `green`, `red` with why, or `pending`. With
  `rift.pushBranches` true a green workspace's own branch is pushed to the same
  branch on origin, never forced, so its PR runs CI on the gated head; a
  refused push is named and leaves the workspace green.
- On the workbox, `{ action: "init", repository, path? }`, `"refresh"`,
  `"check"` (of the session's or `source`'s base), `"deps"` (in the
  named workspace, else the session's directory), `"sources"`, `"prune"` (always
  `--dry-run`) and `"storage"` (`workbox-rift-storage --check` and `df -h` of
  `WORKBOX_RIFT_MOUNT`, else `/workspaces`) run the workbox's own script as it
  is and answer what it printed. Elsewhere they say they need the workbox.

A repository names its checks in its base's Git config, so the tool
knows no repository's commands:

| Key | Meaning |
| --- | --- |
| `rift.gate` | the fast check run before the push; required; with `rift.mergeCheck` set it never runs on a batch |
| `rift.accept` | the slow check run after it, with `RIFT_LAND_BASE` set to the batch's base; after a push, in its own workspace (`land-accept`), owed in `post-land-owed.json` from the push until its result is written, so the next server's minute check runs one a restart cut off (as it is, with `RIFT_ACCEPT_RESUMED=1` in its environment, its receipt naming it resumed; once per host, under the post-land claim, before any owed post-land step) |
| `rift.mergeCheck` | set, the land lands by receipts (below): the one quick check of the merged tree (typecheck, lint and Effect debt of the changed files), run in the integration workspace with `RIFT_LAND_BASE` set, in place of `rift.gate` |
| `rift.focus` | with `rift.mergeCheck`, the focused gate a land runs in a workspace holding no current receipt: `{paths}` becomes the files the workspace changed since the default branch (absolute, quoted), `{threads}` a quarter of the host's cores; unset, such a workspace is not landed |
| `rift.generated` | one value per generated file (repository-relative): its conflict is settled by writing it again, and its rewrite after every batch is committed |
| `rift.regenerate` | the shell line, run at the repository root, that writes them again: on such a conflict, and after every batch's merges and install, before the gate |
| `rift.push` | a Git boolean, default true; false checks the batch without pushing the default branch or removing a workspace |
| `rift.pushBranches` | a Git boolean, default false; with `rift.push` false, push each green workspace's own branch |
| `rift.postLand` | the repository's own work after a pushed batch: a shell line run in the background after the accept check, heavy like it, in the source's post-land workspace (`post-land`, made on first use, kept, put at origin's newest default branch before each run) under the host's one post-land claim (`locks/post-land.lock` beside the land logs, a flock(2) lock every work plugin instance on the host shares, held from reading the owed step through every Git step and the run, `PostLandClaim`), so two never overlap, whichever instance or land started them, with `RIFT_LAND_BASE`, `RIFT_LAND_HEAD` (the pushed commit), `RIFT_POST_LAND_LOAD` (`settled`, `forced` or `loaded`: what the host allows; the step decides what each word means) and `RIFT_POST_LAND_REPORT` set; what it writes to that file is the report the land's session is woken with, and only a step that exits non-zero (woken with its output's last lines) or writes a report wakes it: a run that exits 0 with an empty report, or none, wakes no one, so a step writes one only when something needs action (the dotfiles': a red deep run, a conflict, a red or stuck merge, fork work). A step is owed from the push until it has run, one per base over every land since one last ran (`mods/work/owed.ts`): every load reading the tool takes (a land's, the minute check's) feeds one 5-minute settle window, which a reading at or past the host's cores restarts; a land runs the step at once (`settled`) when no reading in the last 5 minutes was at or past the cores, and else runs it `loaded`, which never pays it: it stays owed, and the wake says what ran and what still waits; the plugin itself reads the load every minute while one is owed, runs it `loaded` again 30 minutes after its last run ended (never while another run holds the claim), and runs it `settled` once its readings have stayed under the cores for 5 minutes (after a restart, 5 minutes of its own readings; the newest loaded reading is kept with the owed steps); a step owed 6 hours runs at the next land whatever the load (heavy, so nice'd), its report saying so. A later land's step replaces the one owed: one run, the newest land's head with the oldest owed base (`RIFT_LAND_BASE`), names every batch it covers, and a land waiting behind a running step finds it run for it. The owed steps are kept in `post-land-owed.json` beside the land logs, so a server restart keeps them (a run cut off by the restart runs again; a file that cannot be decoded is kept aside as `post-land-owed.json.bad-<ms>` and logged, never written over); every change of that file holds `locks/post-land-owed.lock` from its read to its write (`mods/work/filestore/debts.ts`). OpenCode loads one work plugin per directory it serves, and the claim makes the owed step one run per host: a land waits for the claim and then finds the step it owed run or still owed, and the minute check leaves the step to whoever holds the claim (and heeds another instance's loaded reading). The integration workspace is free for the next land at the push: a post-land step that runs long (the dotfiles' merges upstream and runs the fork's checks from its workspace) never holds a land back. Where it must not overlap the checks, it takes the host's land locks, whose paths it gets in `RIFT_LAND_CHECKS_LOCK` and `RIFT_LAND_ACCEPT_LOCK` (`mods/work/process/flock.ts`): every gate and accept check holds the checks lock shared and each accept check holds the accept lock, so the dotfiles' step holds the checks lock only while it moves prime-look (the fast-forward and its install), and the accept lock while it runs the fork's tests. `bun run daily` (and the update plugin's `daily --stage`) takes the same locks outside any land, finding them where the work tool does (`hostLocks` in `mods/work/process/landing.ts`). `remove` refuses the integration and post-land workspaces while a step runs there |
| `workrift.main` | the default branch; else origin's HEAD, else `main` |

### Landing by receipts

A full gate on a batch takes 30 minutes here and over two hours in Ergo, so
a repository can land on the proof its rounds already made instead. With
`rift.mergeCheck` set, a land (pushed, or checked with `rift.push` false)
never runs `rift.gate` on the batch:

1. Before any merge, each workspace's receipt is read (`mods/work/receipt.ts`):
   the newest one in its Git dir (`rift-receipt.json`). It is current when it
   names the workspace's head and the tree of its tracked files as they are on
   disk, and every check in it exited 0. A workspace without a current one (none,
   red, or its head or files moved since) runs `rift.focus` in its own workspace,
   and a green run is its receipt; with no `rift.focus`, or a red run, a
   pushed land stops before any merge and a checked one reds that workspace alone.
2. The workspaces merge as before; then `rift.mergeCheck` runs once on the merged
   tree, unless the land fast-forwarded to one workspace's own receipted head. A
   red one stops the push (a checked land reds the merged workspaces).
3. After the push, its record (each workspace's receipt, how it was covered, the
   merge check's receipt) goes to `receipts/<pushed sha>.land.json` beside
   the land logs, for the next batch's verifier. The accept check (the full
   suite) then runs in the background in a workspace of its own (`land-accept`,
   kept, never a land target), so the integration workspace is free at once and
   the next land never waits for it; a red one is fixed forward as a fix
   unit. The post-land step follows it, and its deep run writes a `deep`
   receipt.

A receipt is any proof a round made at its head: focused tests, mutants
killed, a Quint or model run, real-host laws, the batch verifier's verdict.
A repository names its receipt producers by running them through one script
in the workspace, whatever the repository:

```sh
bun ~/Developer/personal/dotfiles/opencode/scripts/receipt.ts -- '<command>' ['<command>' …]
bun ~/Developer/personal/dotfiles/opencode/scripts/receipt.ts --attest '<proof, e.g. the verifier line and its findings file>' [--code N]
```

The first runs each command in turn (`sh -c`, output passed through) and
receipts them all, red when one fails (exit 1); the second receipts a proof
made elsewhere. Either writes the receipt into the checkout and into
`receipts/<head>.<kind>.json` beside the land logs. Here `bun run gate` by
hand writes one too, and `bun scripts/gate.ts --merge <base>` is the merge
check (the link, every project's typecheck, oxlint of the `.ts` files changed
since `<base>`, and `effect-debt.ts --check --since <base>`, the debt ratchet
held over those files).

A land's own checks hold the host's `land` lock exclusively and the `fork`
lock shared; they never take the checks or accept lock a full gate, an
accept check or a post-land deep run holds. A fork move (`bun run daily`, the
post-land upstream merge) holds the checks lock and then the fork lock, so a
land's check never reads a fork in mid-move.

This repository's base would set:

```sh
git config rift.mergeCheck 'cd opencode && OPENCODE_DEV=$HOME/Developer/personal/.rifts/opencode/prime-look bun scripts/gate.ts --merge "$RIFT_LAND_BASE"'
```

The gate and the acceptance run run as written, at the land's own niceness,
with no scope (`checkArgv` in `mods/work/process/landing.ts`).

This repository's base sets:

```sh
git config rift.gate 'cd opencode && OPENCODE_DEV=$HOME/Developer/personal/.rifts/opencode/prime-look bun run gate'
git config rift.accept 'cd opencode && env -u ANTHROPIC_BASE_URL OPENCODE_DEV=$HOME/Developer/personal/.rifts/opencode/prime-look bun run accept:affected "$RIFT_LAND_BASE"'
git config rift.generated opencode/mods/orchestrate/agents.json
for role in implementor verifier; do
  git config --add rift.generated agents/$role.md
  git config --add rift.generated codex/agents/$role.toml
done
git config rift.regenerate 'bun skills/orchestrate/scripts/agents.ts && cd opencode && bun scripts/agents.ts'
git config rift.postLand 'cd opencode && OPENCODE_DEV=$HOME/Developer/personal/.rifts/opencode/prime-look bun scripts/post-land.ts'
```

Its post-land step (`scripts/post-land.ts`) first runs the owed acceptance
files (the deep run, `accept.ts --owed --json`, which takes the machine's
accept lock itself and yields it to a land's run), then merges upstream
OpenCode into the fork's `prime-look` on the Mac that owns the fork
(`mergeUpstream`, as `bun run daily`'s step 0 does, under the same lock),
refreshes `upstream.json` for the TUI's corner, and reports the outcome with
the fork work it calls for (`scripts/fork-work.ts`): conflicts to resolve,
fork commits upstream now also makes, and fork commits marked to drop once an
upstream change merges. By `RIFT_POST_LAND_LOAD` (absent reads as `settled`,
so a run by hand does everything): `loaded` runs the deep run two wide
without the one-at-a-time files and merges nothing (`upstream: waits for a
settled host`); `settled` runs it with them, as wide as the load leaves room
for (`forced`: two wide), then the merge, and a second deep run when the
merge moved `prime-look` (a new fork head makes every file due). A red deep
run holds the merge. The report opens with the deep block: `accept deep:
green at <head> on <host>: <p> passed, 0 failed, <o> still owed, load <l>.`
or `accept deep: RED at <head> (<n> failed) …` with each failed file's log,
then each file that passed only on its second run and each still owed, with
why. On the workbox it runs the deep run and merges nothing.

A path in these values is written with `$HOME`, never `~`: `sh` leaves a
`~` after `=` in a command's argument as it is, so `env OPENCODE_DEV=~/…`
hands the run a literal `~` directory (the first real land's accept run
failed on it).

The workbox's Bite base, `/workspaces/bite` (origin
`biteinc/maitred`, default branch `master` from origin's HEAD), lands
through pull requests. Its batch gate is `bite gate` over the batch's diff
against `origin/master` (`--branch`), with the DB-backed unit suites forced
on the workbox's local Mongo and Redis (`--require-db`, `--with-infra`
starts what is missing); CI on the PR, triggered by a `/pipeline <suites>`
comment on a stack's top PR, stays the thorough gate. `bite gate` lints with
auto-fix, so the gate line fails when the gate rewrote a file: the branch
still holds what CI's lint would reject. Set it once in the base:

```sh
git -C /workspaces/bite config rift.push false
git -C /workspaces/bite config rift.pushBranches true
git -C /workspaces/bite config rift.gate 'bun bite gate --branch --with-infra --require-db --failures-only && git diff --exit-code --stat'
```

Bite needs no `rift.generated` or `rift.regenerate` (its one lock file,
`bun.lock`, is settled by installing again) and no `rift.accept`.

The gate and accept logs are `${XDG_CACHE_HOME:-~/.cache}/rift-land/<workspace>.<gate|accept>.log`.

There is no `gc` action: `work gc` deletes for good, and work's own verify
found it can lose data, so nothing here runs it; the workbox's nightly
`workrift prune` removes the workspaces idle two days.

The model (the domain files at the root of `mods/work`): `rift.ts` is the
tool's input and the words of each answer, `workspace.ts` what a workspace holds
and the rule for removing one (`removal`), `land.ts` a land's rules and
words, and `model.ts` the handler. The contracts are in `service.ts`:
`Rifts` (`process/`: the `work`, `workrift` and `git` commands; `memory/`
for tests), `Landing` (`process/`: Git and the repository's checks),
`Workbox` (`process/`: the workbox's scripts), `Notices` and
`SessionDirectories` (`opencode/`), with the `Rifts` laws in `laws.ts`. The
plugin's option `workrift` defaults to whether `workrift` is on PATH, and
`cmd/work`'s `work`, the binary, to `work`. `tests/work.test.ts` proves the
flow in real OpenCode on the real `work` binary;
`mods/work/process/landing.test.ts` runs Landing on real Git repositories;
`mods/work/process` runs the laws on `work` and on the workbox's own
`workrift` script (with a no-op `flock`), in a scratch HOME.

## Tool names

`cmd/tool-names` is a server plugin that answers a call of a tool that does
not exist when its name is a case or one-edit miss (a letter added, dropped,
changed, or two swapped) of exactly one real tool, or of that tool's alias on
the Claude login (`mcp_T<base64url>`, `mods/anthropic-auth/tool-alias.ts`):
`There is no "shll" tool; did you mean "shell"? Call "shell" with the same
input.` It answers rather than runs the real tool, because other plugins'
`execute.before` hooks (the guard, orchestrate) have read the wrong name by
then, and a renamed call would pass them unseen. Every other unknown name gets
OpenCode's own answer. A kernel cell's `tools.<name>` misses are the kernel's
to answer: they never reach the registry's hooks. The rule is `nearest` in
`mods/tool-names/near-miss.ts`.

## Stall watchdog

`cmd/stall` is a server plugin that profiles the server's own event-loop
stalls, so a stall names its cause without anyone sending the process a
signal. It measures the main thread's lag with a drift check (a tick sleeps
250 ms and the time past that is the lag, on the monotonic clock, so a host
that sleeps is no stall) and keeps the runtime's CPU profiler
(`node:inspector`, the same one the binary's SIGPROF profile uses) sampling
every 10 ms in windows of 30 s, dropped while nothing happens. A lag of 2 s or
more is a stall: the window it fell in samples 10 s more, then is written to
OpenCode's log directory (`~/.local/share/opencode/log`) as
`stall-<UTC time>-<lag>ms-<pid>.cpuprofile` (open it in Chrome DevTools or
speedscope), with `stall-….json` beside it: the stall's lag and time, the RSS
at the tick before it and after it, and the heap and RSS at the window's end.
One warning names the file: `stall watchdog: a 5321 ms event-loop stall; CPU
profile <path>`. At most one capture per 10 minutes (a stall inside that is an
info line, `no capture`), and the 5 newest captures stay. No heap snapshot: on a
multi-GB heap it would be a stall of its own. The sampler takes samples only
while JavaScript runs, so an idle server's windows are empty and a busy one's
cost a few milliseconds to drop.

OpenCode runs a copy of the plugin per location in one process with one
profiler, so the copies take turns: the first listed on the process runs the
watchdog, and the next takes over within 5 s when it leaves. The options
(`thresholdMs`, `tickMs`, `windowMs`, `captureMs`, `cooldownMs`, `keep`,
`intervalUs`, `turnMs`, `dir`) are listed in `cmd/stall/server.ts`; the rule
is `step` in `mods/stall/watch.ts`. `tests/stall.test.ts` proves it in a real
OpenCode service, with a test-only plugin whose RPC busy-waits on the main
thread. The binary's SIGPROF profile drives the same one profiler: while the
watchdog runs, whichever of the two stops first ends the other's window, and
the other's stop fails with a logged error (the watchdog then samples a new
window). Send no SIGPROF to a server that runs the watchdog.

## Idle compaction

`cmd/idle-compact` is a server plugin that compacts a large session that has
gone idle shortly before its prompt cache expires, as Claude Code does. While
the cache is warm the compaction reads the long prefix from cache; once it
expires, the next message would write the whole context again. It runs
OpenCode's own compaction (`session.compact`), so the next message starts
from the summary.

A session compacts at its cache's expiry less a margin when all of these hold:

- it is a main session (a subagent's only with `subagents: true`);
- it does not run (a session waiting on a permission prompt counts as idle;
  one waiting on a foreground subagent runs, since the subagent is its tool
  call);
- its last request read from or wrote to the cache, and its prompt (input,
  cache read and cache write) is above the threshold: 30% of the model's
  window or 60,000 tokens, whichever is smaller;
- no compaction came after that request, and the cache has not expired;
- that request is not the first after a compaction: the first one only loads
  the summary, so a session that compacted (idle, on the window, or by hand)
  waits for real work before it compacts again;
- compacting costs less than letting the cache expire, at the model's catalog
  prices. Letting it expire, the next request writes the whole prompt again;
  compacting, the summary request reads it from cache and writes a summary
  (estimated at 32,000 output tokens), and the next request writes the
  summary's prompt (estimated at 64,000 tokens). An Anthropic hour's cache is
  written at twice the input rate. On Opus 5.5 with an hour's cache this pays
  above about 148,000 prompt tokens; with a 5-minute cache, above 200,000. A
  model the catalog does not price compacts on the threshold alone.

The cache's life counts from the last request's start (title requests
aside), as Anthropic counts it. Its length is the one the request was sent
with, resolved as the auth plugin resolves it: the model's `cache.ttl`, else its
provider's, replaced by the agent's own `request.settings.cacheTTL` (an
orchestration role's 5 minutes) when one is configured; with none
configured, the provider's default: 5 minutes for Anthropic, 30 minutes for
OpenAI GPT-5.6 and later, 5 minutes for older OpenAI models. Other providers
are not compacted unless `ttlSeconds` is set. When the catalog, the provider
or the agent cannot be read, or the catalog no longer has the model, no
default stands in: the session is skipped as `ttl-unknown` (unless
`ttlSeconds` is set). The margin is 60 s for a cache of 5 minutes or less and
5 minutes for a longer one. A new request, a queued message or a started
execution cancels the session's timer; it is set again when the session
settles.

The plugin decides the recent main sessions once the catalog has been quiet
for 2 s after it starts, and again 2 s after each `provider.updated`,
`model.updated` or `agent.updated`. OpenCode loads its config plugins after
ours, so while it reloads the plugins a provider reads without its
configured `cache.ttl`; deciding then would judge an hour's cache by the
5-minute default and compact it early. The catalog's events come once the
reload is applied, and the decisions they trigger name the right lifetime.

Background subagents and shells do not hold an idle session back. Their
notice wakes the session when they end, and a wake after the cache expired
would write the whole context again, so the timer runs as for any idle
session: work still running when it fires leaves the session compacted, and
its notice lands on the summary; a notice that comes first wakes the session
and cancels the timer.

Each decision is one line: `compaction scheduled` (in how many seconds, the
cache's lifetime, the prompt's tokens, the threshold), `compacting the idle
session`, or `not compacting` with its reason (`running`, `too-small`,
`expired`, `compacted`, `no-new-work`, `costs-more`, `no-cache`,
`ttl-unknown` with what could not be read as `unresolved`, `no-request`,
`subagent-session`, `unreadable`). Scheduled, compacting and not compacting a
session above the threshold log at info; `too-small`, `no-request`,
`no-cache`, and any skip of a session at or below the threshold, at debug.
Each line has the session, what triggered it (`settled`, `timer`, `resume`,
`catalog`), the cache's age,
the background work still running (`busy`), and the price check: `verdict`
(`pays`, `costs-more`, `unpriced`), `avoidedUsd`, `costUsd` and
`breakEvenTokens`.

Options: `ttlSeconds`, `shortMarginSeconds` (60), `longMarginSeconds` (300),
`thresholdRatio` (0.3), `thresholdTokens` (60000), `subagents` (false). An
absent option takes its default; a malformed one stops the plugin.

The compaction is OpenCode's requested one, asked for with the fork's
`reason: "auto"`, so the transcript records it as automatic; a host without
`reason` records it as manual. Orchestrate's compaction window triggers the
fork's automatic compaction inside a request as the context nears the
window; idle compaction runs only between requests,
so the two never run at once, and orchestrate's `compaction` hook adds what it
keeps to both.

Background compaction is default on in the fork (upstream #64290 removed
its `background_compaction` flag). Once a session's context is
within 60k tokens of its compaction ceiling (orchestrate's window included),
or half the room its cycle started with when that is less, the host
summarizes everything before the latest response in the background, while
that response's cache has at least 30 s left, so the request reads the
prefix from cache, and holds the summary. The automatic compaction that
follows swaps it in with no summary request (its row reads finished at once,
`◇ Compacted automatically · 88k → 500 tokens · 12ms`), and so does an idle
compaction: the host's requested compaction takes a held summary too, so
the plugin needs no change. `tests/idle-compact.test.ts` and
`tests/prime-precompute.test.ts` show both on the scripted model. A held
summary that is never used still cost its request: one summary call over
the conversation up to the latest response, mostly cache reads, plus the
summary's output tokens. It goes unused when the session never compacts
(it ends, or the server restarts), when the tail since it outgrows 40% of
the budget (a new one is written), or when the compaction is an overflow.
A project config with its own `experimental` block hides the global flag
(the host reads `experimental` from the highest-priority document that
sets it).

A session the pool is about to move to another login compacts first when
that pays: a prompt cache belongs to one login, so the moved request writes
the whole prompt again. As a turn starts (`experimental.wake`, before
anything is built for it) the plugin asks the pool's `move` method where the
session's next request would go, recorded nowhere; a move names the login
its cache lives on, the one it goes to, and whether the old one still serves
(not held). `beforeMove` in `idle.ts` then compacts when the last request is
above the idle threshold, is new work, its cache has not compacted already,
and compacting costs less than the move writing the prompt again (`billOf`
in `price.ts`: the summary reads the prompt from the warm cache on the old
login, or uncached on the new one when the old is held). The compaction is
steered ahead of the input, and the pool keeps a compaction on the login its
cache lives on unless that login is held, so the summary request reads it
there and the moved request carries the summary. On Opus 5.5 with an hour's
cache, 211k tokens moved as they are write $1.69 again; compacted on the old
login first they cost $1.19, on the new one $2.00 (no compaction then); 20k
is under the threshold and just moves. A refused or failed compaction leaves
the turn to go uncompacted, and the cache counts as compacted, so a move gets
one attempt. A move decided inside a turn (the pinned login held, out of the
pace, or refusing with a 429) comes to the same decision at the Step's
`experimental.model.resolve`: the plugin sets the fork's `compact` on the
Step, and the host compacts before the Step's request and routes it again
(once per Step; a compaction that fails sends the request uncompacted). The
wake and the Step ask the pool first and read nothing of the session when it
answers no move (no pool, no cache on a login). The cache line names it:
"compacted before the pool moved it to another login" (with "mid-turn" for a
move inside a turn), and "the pool moved it to another login mid-turn" for a
move that did not compact. `cmd/pool/pool-move-compact.sim.test.ts` proves
the turn's start and `cmd/pool/pool-move-compact-midturn.sim.test.ts` the
turn's inside on two simulated logins.

The model (the domain files at the root of `mods/idle-compact`): `idle.ts`
decides from a session's facts (`due`, `beforeMove`), `cache.ts` holds the providers'
lifetimes and the margins, `price.ts` what compacting costs and avoids, and `model.ts` is the `IdleCompactor`, one timer
per session. It asks the `Sessions` contract in `service.ts`, implemented in
`opencode/`, with the laws in `laws.ts`. `tests/idle-compact.test.ts` runs it
in real OpenCode on a 20 s cache.

## Model at the next compaction

Switching a long session's model mid-conversation makes the new model write
the whole context into its cache at full price. A queued switch waits for a
moment where that write is paid anyway:

- **After the next completed compaction.** The outgoing model writes the
  summary (its cache holds the prefix, read at the read rate), and the very
  next step is the new model's, on the short summary.
- **At the next wake after the cache expired.** As the session starts a turn
  (a prompt, or a synthetic message that wakes it) past the last request's
  start plus its cache lifetime plus a grace (60 s), the switch lands before
  the turn's first request. Inside the lifetime it never applies; when any
  fact is unknown (no request since the last compaction, an uncached request,
  a lifetime the catalog cannot say) it waits for the compaction instead.

Ways in:

- `/model-next` in a session: the catalog's models, then the variant when the
  model has any. With a switch queued, its first option is `Cancel the queued
  switch`. `compact now` (ctrl+o) queues the highlighted model and compacts at
  once.
- The model picker (leader then m): `at next compaction` (ctrl+g, the TUI
  plugin's option `bind`) queues the highlighted model.
- An agent: the `model_next` tool (`action: queue | cancel | status`, `model:
  provider/model[#variant]`, `session` defaulting to its own), the same rule
  as the other two, in plain words back. Which model a session runs on is the
  owner's call: an agent queues one only when asked.

Prime's tray under the composer reads `old → new queued` while one waits.
A refusal is a toast saying why: the session's own model, a model (or variant)
the catalog lacks, no such session, or a session on native compaction (the next
model could not replay its window). Any direct model switch drops the queued
one; a failed compaction keeps it; a restart keeps it (it lives in the
session's metadata, key `modelNext`, naming its session, so a subagent's copy
of its parent's metadata is ignored). A target the catalog lost by the time it
applies stays queued, with a warning in the log.

Options (server): `ttlSeconds` (a lifetime for every model, as idle
compaction's) and `graceSeconds` (default 60). It applies only inside the
host's awaited hooks `experimental.compaction.ended` and `experimental.wake`
(`prime-look`): a plugin acting on the compaction's event or a timer at the
expiry lets a request through first (`mods/model-next/model_next.qnt`). The
wake hook does not run for a steer into a running turn, nor for a
continuation after a restart, so a cache that expires during a long tool call
switches at the next compaction or fresh turn. Idle compaction is unchanged:
when it compacts, its compaction applies the switch.

## Auto-title

`cmd/auto-title` keeps a long root session's title on its work: as the session goes idle, OpenCode's own title path
(the one `/rename` with no argument takes: the original request and the recent conversation) names it again once 30
minutes and 6 turns have passed since its last title (options `afterMinutes`, `afterTurns`), and after a compaction with
a turn since then. A title you set (`/rename <text>`, the rename dialog) pins the session until you run `/rename` with no
argument; an agent's `opencode_session_rename` does not pin. Subagents keep their role lines; a busy session waits for its
next idle; one title request runs at a time on the host and a failed one leaves the old title. The rule is `due` in
`mods/auto-title/retitle.ts`, the handlers in `model.ts`, the pins and counts in the plugin's storage
(`opencode/tracks.ts`); it needs the fork's plugin `session.update` with an empty title generating one.
`cmd/auto-title/model.test.ts` tests the rule on the test clock, `tests/auto-title.test.ts` in real OpenCode.

## Session mail

`cmd/mail` is a server plugin that lets the sessions on one OpenCode server
write to each other, so two agents can coordinate without the owner relaying.
It adds two direct tools, offered to every session (main and subagent) and
reached from a kernel cell as `tools.sessions` and `tools.message`. Its one
option, `listen`, reaches the sessions of a paired host too (Mail between
hosts, below).

- `sessions({ search?, children?, limit? })` lists the server's sessions,
  newest activity first: id, title, `running` or `idle`, agent, directory,
  last activity, and the parent of a subagent's session. Main sessions by
  default; `children: true` adds subagents'. `search` matches text in the
  title, directory or id; `limit` is 20 by default, at most 100. Archived
  sessions are left out; the caller's own is marked `(you)`.
- `message({ to, text, wake?, replyTo? })` writes `text` into the session
  `to` names. A `ses_…` id names that session; other text names a title: an
  exact title in any case, else the one title that contains it. More than one
  match is refused with up to five of them named, as are no match, the
  caller's own session and an empty text.

A message is a synthetic user message in the receiver, delivered as a steer.
A running receiver reads it at its next step; an idle one starts a turn to
read it, unless `wake: false`, which leaves it for its next turn. The receipt
says which. The receiver's model reads a header above the text:

```
✉ Message from session "Mail A" (ses_…), sent with the message tool. It is not the user speaking.
To answer, call the message tool with { "to": "ses_…", "text": "…" }; answer only if it asks for something.

<text>
```

`replyTo` (an id or a title, default the sender) sends answers to another
session; the header's second line then names it. The answer line asks for a
reply only when the message asks for something, so two sessions do not answer
each other forever. The transcript shows the message as one line,
`✉ from <sender> · <first 80 characters>`: the fork draws a synthetic
message whose metadata source is `mail` with the `✉` icon, then the
message's description. The message's
metadata is `{ source: "mail", from, replyTo }`. Each delivery is logged at
info as `mail: <sender> → <receiver>`, annotated with both ids, the reply
session, the delivery and the text's first 200 characters.

### Mail between hosts

Two hosts' servers (the Mac and the workbox) pair once and then write to each
other's sessions. Each runs the plugin with `listen: { hostname, port? }`: a
small HTTP listener of the plugin's own on that one address (port 4196 by
default; a wildcard such as `0.0.0.0` is refused and logged, so nothing
listens). `bun run daily` sets it to the host's Tailscale address
(`tailscale ip -4`) on the owner's hosts (`FLEET`), and leaves it off
elsewhere. OpenCode's own server stays on loopback: a peer reaches only the
listener's three routes, never the rest of OpenCode's API.

Pairing, run once by hand (both listeners up):

```
# on the workbox
bun ~/Developer/personal/dotfiles/opencode/cmd/mail/pair.ts invite
# prints, good for ten minutes and once:
#   bun …/cmd/mail/pair.ts join http://100.x.y.z:4196 <code>
# run that on the Mac
```

`invite` keeps only the code's hash; `join` sends the code with this host's
mail name (`--name`, default the host name without `.local`) and listener
address, and the inviter answers with a fresh 32-byte secret, so both hosts
keep each other's name, address and that secret in
`$XDG_STATE_HOME/opencode-mail/pairs.json` (0600). `pair.ts list` shows the
peers (never the secret); `pair.ts forget <name>` drops one (run it on both
hosts to unpair).

Every request between paired hosts is signed with the shared secret
(HMAC-SHA256 over the method, path, time, a random nonce and the body,
`pairing.ts`). The listener refuses with 401, and logs at warning, a request
from an unpaired name, a bad signature, a time more than 60 s off, or a nonce
it saw already; a wrong, used or expired pairing code is refused with 403.
Tailscale (WireGuard) encrypts the traffic.

Once paired, `sessions` also lists each peer's sessions, marked
`· on <host>` (a peer that cannot be reached is named on a last line), and
`message` to an id this server lacks offers it to each peer in turn (titles
name only this server's sessions). The peer composes the letter, naming the
sender `on host <name>` with the id to answer, and delivers it as a local
one, a `✉` notice; an answer at that id comes back the same way. An id no
host has is refused naming the hosts asked and any that could not be.

Why a listener of its own, not OpenCode's server: OpenCode's pairing
(`opencode pair`) issues a session token that is good for its whole API, and
reaching it from the other host means binding the whole server to the tailnet
(`opencode service set hostname`). A mail secret per peer reaches only mail.
The plugin needs no hook in the fork: it runs `Bun.serve` itself. OpenCode
serves the plugin once per directory; one instance binds the port and the
others try again every 30 s.

OpenCode loads a directory's plugins on its first request and unloads them an
hour after its last session event, so a server no client uses would not
listen. The launcher daily writes (`~/.local/bin/opencode`) asks a started or
restarted service for its resident location,
`~/.local/state/opencode-prime/resident`, whose own config keeps it loaded
(`experimental.location_idle_timeout: false`), so the listener runs from the
start for the life of the server. `tests/mail-start.test.ts` starts a service
through that launcher and delivers a signed letter to it with no client.

The model (the domain files at the root of `mods/mail`): `directory.ts`
lists sessions (`select`, `listing`), `address.ts` holds the addressing rules
(`isSessionID`, `byTitle`, `notSelf`) and their refusals, `letter.ts` writes
the header, the transcript line and the receipt, `pairing.ts` the pairing and
request-signing rules, `peer.ts` the listener's routes and bodies, and
`model.ts` is `Mail`, which resolves `to` and `replyTo` and sends, here or to
a peer, and takes a peer's parcel (`receive`). It asks the `Sessions`,
`Peers` and `PairStore` contracts in `service.ts`, implemented in
`opencode/`, `http/` (the peers and the listener), `filestore/` and `node/`
(the crypto), with the laws of `Sessions` in `laws.ts`.
`tests/mail.test.ts` runs two exchanges in real OpenCode: a ping and its
answer between two idle sessions, and a message steered into a running one.
`tests/mail-peer.test.ts` pairs two real OpenCode servers with the real pair
command and sends a message each way. `cmd/mail/pair.test.ts` covers the
pairing and the refusals over real HTTP in one process.

## The digest page

The digest plugin (`cmd/digest/server.ts`) serves a page of the runs'
projects and messages on port 8240. It listens in two places:

- `http://127.0.0.1:8240`, for this host's browser.
- Each of the host's tailnet addresses (its `100.x.y.z` and its `fd7a:…`
  address), for his phone and other devices on his tailnet. Open it by
  address (`http://100.x.y.z:8240`): under its MagicDNS name it only sends
  you on to the address (see "The address only" below).

It never listens anywhere else. `mods/digest/bind.ts` refuses, in code, any
address that is not loopback or in Tailscale's ranges (`100.64.0.0/10`,
`fd7a:115c:a1e0::/48`), a wildcard included. It uses no Funnel and no share.

The tailnet addresses are the ones Tailscale itself names
(`Self.TailscaleIPs` in `tailscale status --json`) that are also on one of
the host's interfaces and in those ranges. Being in `100.64.0.0/10` is never
enough: that is shared CGNAT space, which Cloudflare WARP, carrier hotspots
and some VPNs also use. The plugin runs the CLI from fixed paths only (the
Mac app's, Homebrew's, `/usr/bin`, `/usr/sbin`), never through `PATH`. It
reads the status when it starts and again every 30 s. With no CLI, a CLI that
fails or hangs, output that does not parse, or Tailscale not running, the
tailnet listener stops and the page is on loopback only until Tailscale
comes back.

**Plain HTTP on the tailnet.** The page uses no TLS there. Tailscale's
WireGuard encrypts every packet between his devices, so a request never
crosses a network in clear. The page sends the same headers on both
listeners (a strict CSP, `no-store` on data). Its token never goes in a URL.

**Pairing.** On loopback, the page and its marks are open, and only an
answer needs a paired browser. On the tailnet, two plugin options decide who
needs one. Both default to `"paired"`: everything needs a paired browser
except the shell page itself, whether this browser is paired, the pairing
itself and `/health` (which then answers `ok` alone), so an unpaired phone
sees only how to pair.

**His devices.** His tailnet is shared: it holds other Tailscale users'
devices too (colleagues' laptops, servers). So `"member"` never means "any
device on the tailnet". It means one of his own devices: a device whose
Tailscale user (`UserID` in `tailscale status --json`) is this host's own.

- A tagged device or one shared in from another tailnet is not his.
- Neither is an address the status does not name.
- The request's source is the socket's peer address. A header such as
  `X-Forwarded-For` is never read.
- The status is read again every 30 s. A read that fails, or Tailscale not
  running, makes every source "not his" at once. A list older than 75 s
  counts for nothing. So a device removed from his account stops being his
  within a recheck.

The two options:

- `digest.tailnetRead: "member"`: his devices read the page unpaired.
- `digest.tailnetWrite`:
  - `"member"`: his devices also mark (read, Later, a name) and answer
    unpaired.
  - `"member-except-hosts"`: as `"member"`, except the agent machines, which
    still need a paired browser, as loopback does for an answer. The agent
    machines are this host and the hosts named in `digest.agentHosts`.
    An agent running there must not act as him.

Being an agent machine only ever takes a permission away. It never makes a
device his: a device of another Tailscale user stays a stranger whatever it
calls itself.

`digest.agentHosts` and `digest.excludedDevices` are lists of MagicDNS
names, and nothing more: the config never holds an address or an ID. Each
host keeps a **device store** that keys every one of those names by its
Tailscale stable node ID (`ID` in `tailscale status --json`). A device
cannot change its ID, so renaming it changes nothing.

An ID enters the store only by hand, with one command, run on each host:

```sh
bun ~/Developer/personal/dotfiles/opencode/cmd/digest/devices.ts exclude lenovo-rescue
bun ~/Developer/personal/dotfiles/opencode/cmd/digest/devices.ts agent cristians-macbook-pro-rex
bun ~/Developer/personal/dotfiles/opencode/cmd/digest/devices.ts list
```

- `exclude <name>` and `agent <name>` look the name up once, among this
  host's own Tailscale user's devices only (never another user's), by
  MagicDNS name or its first label (never HostName). They print the device
  they found (name, OS, last seen, ID) so you can confirm it is the right
  one, and write its ID. With no device or several, nothing is written.
- `--id <ID>` adds an ID with no name lookup. It must still be the ID of
  one of his own devices now.
- Every write, by name or by `--id`, checks each ID it adds against
  Tailscale's status, read again under the store's lock. A typo, a
  colleague's ID, a device no longer on his tailnet, or a status that does
  not read (Tailscale stopped): exit 1, nothing written. So the store only
  ever holds IDs that were his devices when written; one that later matches
  nothing is a device gone (`unmatched`, harmless).
- A full MagicDNS name (`lenovo-rescue.<tailnet>.ts.net`) keys the name the
  installer ships, its first label (`lenovo-rescue`).
- `forget exclude|agent <name>` removes a name and all its IDs; a name not
  in the store exits 1.
- `list` shows both copies' condition and which device each ID is now.

The installer and the plugin never look a name up. A configure ships the
names, and the plugin reads the store at each status read. So a rename, a
re-registered device, another of his devices taking the name, or a lost
store never changes which device a name keys.

The store has two copies, each written whole and atomically (a temporary
file fsynced and renamed over, under a lock, so two commands at once both
land): `~/.local/state/opencode-digest/devices.json` and
`~/.config/opencode-digest/devices.json`. The plugin uses the IDs of both
copies together.

- An excluded name that no readable copy keys closes the tailnet for every
  device, reads and writes, to pairing only. That covers a store absent,
  emptied, truncated, garbled, of another version or shape, unreadable
  (mode 000, a folder in its place), and a name never keyed. Health says
  `writes=paired:unkeyed:<names>[:agent-unkeyed:<names>]:store-<copy 1>/<copy 2>`,
  naming every name still to key at once. A copy that is not a regular
  file (a folder, a FIFO) is unreadable at once, never waited on.
- An agent name that no copy keys closes the writes the same way
  (`writes=paired:agent-unkeyed:<name>:store-...`).
- When one copy is lost or the copies differ, the other still keys, and
  health notes it: `excluded=<n>:store-absent/ok` or
  `excluded=<n>:store-copies-differ`. Run the command again (any `--id`
  already there) to write both copies afresh.
- A store neither copy reads is never written over: the command refuses,
  and you move the bad file aside.

So a host's first install is closed to pairing until the command has been
run there. That is intended: run `exclude` and `agent` on each host after
the install, and confirm each printed device is the right one.

A keyed device is excluded, or an agent host, by any of its IDs or by its
MagicDNS name: matching more only restricts. An exclusion whose IDs and name
match no device of his means the device is gone, for example removed from
his tailnet. That is harmless: access stays as it is, and health notes
`excluded=<n>:unmatched:<name>`. An agent name that matches none of his
devices closes the writes (`paired:unresolved:<name>`).

The installer (`scripts/daily.ts` `digestEntry`) ships `tailnetRead: "member"`
and `tailnetWrite: "member-except-hosts"` on his two hosts. Each host's
`agentHosts` is the other host's name (`bite-cristian` or
`cristians-macbook-pro`) and his rex Mac (`cristians-macbook-pro-rex`).
`excludedDevices` is `lenovo-rescue`. To go back, set `tailnetWrite` to
`"paired"` there; `"member"` lets the agent machines write too.

So his phone marks and answers with no pairing prompt. A browser on the Mac
or the workbox pairs as before. A colleague's device reads nothing.

**Every host on one page.** `digest.peers` names the other hosts
(`[{ name, host }]`; the installer ships each fleet host's other hosts, which
are also its agent hosts). Each host's page shows its own projects and its
peers' side by side, each labeled with its host.

- A peer is found only as the device this host's device store keys for its
  name, by stable ID, never by a name lookup. A peer the store does not key,
  or that is not on the tailnet now, shows as a line ("workbox is
  unavailable, last seen …") and adds no project. One that runs a build this
  one cannot read shows as "workbox runs a build this page cannot read" until
  both hosts are updated.
- Each host reads `/peer/view.json` from each peer every 15 s, at the
  peer's address and sending no credential and no Origin. The peer judges
  that read like any other: the reader is an agent machine, so it reads
  where `tailnetRead` is `"member"` and its own store is keyed.
- An item's state lives only on the host that owns it. The page sends a
  peer's item's mark, Later, name or answer straight to that host, with no
  token. No host writes for another.
- That host lets only its peers' pages write to it cross-origin, by CORS:
  a POST to one of the write routes (`/api/mark`, `/api/later`,
  `/api/name`, `/api/since`, `/api/answer`) sent to its tailnet address
  (never under a name) whose Origin is exactly one of the origins of the
  device its store keys, by its Tailscale addresses alone
  (`http://<IPv4>:<port>`, `http://[<IPv6>]:<port>`, as a browser spells
  them), never a name and never a pattern. Its preflight is answered (204)
  only for such a write, from a source on the tailnet, with the page's
  header and JSON's type (never the token's header); a preflight for any
  other path, pairing included, gets the same 405 as with no peer named.
  Which server answers a name is the browser's resolver's choice; an
  address reaches the keyed device by Tailscale's routing.
- It then applies its own policy to the request's source, with no token
  (one that comes along is not read), as it would to its own page's
  tokenless request:
  - Under the shipped `tailnetWrite: "member-except-hosts"`, his phone
    writes from either page; a browser on an agent machine is refused
    (401).
  - Under `"member"`, an agent machine's browser writes there too.
  - Under `"paired"`, or with the switch closed (`writes=paired:<why>`),
    every peer write is refused (401).
  - Another user's device, or one in `excludedDevices`, is refused (401)
    under every switch, and an address outside the tailnet gets 403.

  On a 401 the page links to that host's own page, to pair and act there.
  A token never leaves its own host's page.
- Nothing else crosses origins: on the tailnet a read, a pairing or a POST
  to any other path that sends a peer's Origin is refused (403), and so is
  any write on loopback.
  No answer but a peer write's carries `Access-Control-Allow-Origin`, so a
  peer's page reads nothing of another host's.
- On the tailnet no page is open under a name (see "The address only"):
  a name's `GET /` sends the browser on to the address, and any other
  request under a name gets 421, token or not. A tab left open under a
  name from before keeps its last view, locks its controls and links to
  this page by address, where a browser paired under the name pairs again.
  On loopback, `localhost` is a name too: that page acts on its own host's
  items as before, and for a peer's items it shows "Open this digest by
  address to act on workbox's items", with the address links, instead of
  writing, since a peer allows its peers' tailnet address origins alone.
  The `127.0.0.1` page does try; the peer refuses that origin, and the
  page says it cannot write to that host and links to that host's page.

**Health.** Health on the tailnet answers an unpaired request `ok` alone. On
loopback the line ends with
`writes=<switch> members=<n> writers=<n> excluded=<n>[:unmatched:<name>][:store-...]`.
In order: the write switch in force; his other devices' count, excluded ones
left out; how many of those mark and answer as him with no token right now
(those that are not agent machines); and how many devices the exclusions
keep out. If one of the writers runs agents too, name it in
`digest.agentHosts`.
A closed switch reads
`writes=paired:<why>`, for example `paired:unresolved:<name>`,
`paired:unkeyed:<name>:store-...`, `paired:agent-unkeyed:<name>:store-...`,
`paired:status:<why>`, `paired:stale` or
`paired:starting`.

To pair a phone:

```sh
bun ~/Developer/personal/dotfiles/opencode/cmd/digest/pair.ts
```

The command prints a one-use code (good for five minutes) and the page's
tailnet URLs: its addresses, `http://100.x.y.z:8240` and
`http://[fd7a:…]:8240`. Open one of them on the phone and type the code. The
token is kept in that origin's `localStorage`, so each address pairs on its
own. Keep using one URL (bookmark the `100.x.y.z` one).
`pair.ts --list` shows the paired browsers and `--revoke <id>|all` unpairs
them.

**The address only.** On the tailnet the page answers at its address alone,
never under a name. `http://<host>.<tailnet>.ts.net:8240/` and
`http://<host>:8240/` only send the browser on to the address (a 308 built
from the listener's own address); every other request under a name is
refused (421), with a token or without. The reason: his phone reads and
writes with no token, so its place on the tailnet is the credential, shared
by every page open in its browser. Which server a name reaches is up to the
browser's resolver, not Tailscale: a hostile Wi-Fi's search domain, or a
name rebound to the host after an attacker's page loaded under it, puts a
stranger's page in that name's origin, where it could read the view and mark
or answer as him. No resolver decides where an address goes. A token kept
under a name's origin is no safer (a page in that origin reads its
`localStorage`), so a browser paired under a name before 2026-11-22 pairs
again at the address.

Loopback is unchanged: `127.0.0.1` and `localhost`. The browser and the hosts
file keep `localhost` on this machine, never DNS, and the loopback page is
open to programs on this host by design.

**Refusals.** A request whose `Host` is not one the listener serves under
(on loopback `127.0.0.1` and `localhost`, on the tailnet its address as a
browser writes it) is refused (421) on every route, except a `GET /` or
`HEAD /` under one of the tailnet listener's names, which is sent on to the
address. So a hostile name pointed at the address (DNS rebinding) reads
nothing. A write must come from the origin of the `Host` it names, with the
page's header, as JSON; on the tailnet any other request that sends an
Origin must send that one too (an empty, blank, `null`, doubled or
path-bearing one is refused). The one exception is a named peer's page
writing a mark or an answer (above). Pairing tries are limited by source
address:

- each address may fail 5 times a minute;
- past 30 failures a minute from all addresses together, an address that has
  failed already waits;
- an address with no failure in the minute always gets its try.

So no device on the tailnet can lock pairing for the others. Programs on this
host share one address, 127.0.0.1, with its browser; they run as him, and
could read the pairing file anyway.

**Health.** `GET /health` answers one line:

```
digest ok <build> host=<h> events=<n> last=<iso> peers=<up>/<named>|none tailnet=yes|partial|held|no:<why>
```

`peers=<up>/<named>` counts the peers `digest.peers` names and how many of
them answered at their last read (every 15 s); `none` means it names none.
The installer names each host's other fleet host, so a healthy host reads
`peers=1/1`; `peers=0/1` means the peer is down, not keyed, or on a build this
one cannot read.

`tailnet=held` means another server instance holds the tailnet port, and
`partial` that it holds one of the two addresses (during a restart). `no`
says why, for example `no:no-cli`, `no:not-running:Stopped` or
`no:no-address`. A log
that does not read gives `digest sick …`. On loopback the line is open. On
the tailnet an unpaired request gets only `ok`. After each restart, the
update's handoff logs the line (`handoff (first): digest ok …`). A sick or
silent digest is logged as a warning and never rolls a build back.

**Several servers.** OpenCode loads the plugin once per directory it serves.
Only one instance holds each listener: the socket is made without
`SO_REUSEPORT`, so a second bind of the same port fails, on Linux as on macOS
(measured with Bun 1.4.4 on both). The other instances try again every 30 s,
so a restart hands both listeners over.

## Background questions

`mods/questions` lets an agent ask the owner something without stopping.
Its plugins are `cmd/questions`
(`server.ts` and `tui.tsx`); neither takes options.

The server adds the `ask_user_async` tool, a direct tool (a kernel cell calls
it as `tools.ask_user_async(...)`):

- `ask_user_async({ questions?, withdraw? })` asks 1-3 questions, each
  `{ question, header?, options?, assume }`: a header of at most 30
  characters, at most 4 choices with distinct labels, and the assumption the
  agent works on meanwhile. It returns at once:

  ```
  Asked in the background; nobody has answered yet:
  - q1: Which database should the cache use? · assuming SQLite
  Continue on your assumption now. An answer arrives as a message in this session if the user gives one; if it differs from your assumption, revise the work that rests on it.
  ```

- Ids are `q1`, `q2`, … per session. Asking the same text again replaces the
  open question; `withdraw: ["q1"]` takes questions back (the description
  tells the agent to withdraw one the user answered another way, in chat, in
  a file or by acting on it, so it leaves the tray); at most 8 stay open
  and a ninth drops the oldest. The receipt names each of these.

A subagent asks its orchestrator, not the owner. The orchestrate plugin
(`mods/orchestrate/asking.ts`, `opencode/asking.ts`) adds two direct tools
over the questions server's `put` and `reply` RPC:

- `ask_orchestrator({ questions?, withdraw? })`, the same input: a session
  with a parent asks, and its questions are put to that parent (`to`). The
  parent gets one letter per ask that wakes it: each question by its ref
  (`<asking session>:<id>`), its choices and the assumption, how to answer,
  and a nudge to answer from the documents that exist (`NORTH_STAR.md`,
  `AGENTS.md`, `CLAUDE.md` in the asker's directory and its repository root,
  the principles by the `principles` tool) and the run's ledger, and to ask upward
  itself (`ask_user_async` from a root, `ask_orchestrator` otherwise) what
  they do not settle. The subagent's receipt carries the same nudge.
- `answer_subagent({ answers: [{ id, text }] })`: the session a question is
  put to answers it; the answer reaches the subagent as the owner's would.
  A ref not open or not put to the caller refuses the whole call.
- The swap: a subagent agent has `ask_user_async` denied, a primary one
  `ask_orchestrator`, and the wrong one is refused before it runs whatever
  the agent. Nothing forwards: a question climbs one level per ask, and only
  a root's own question reaches the owner. A held question the asker
  withdraws (or replaces, or drops) is told to its parent in a notice that
  does not wake it.
- `open` lists only the owner's questions; the ones put to a session come
  beside them as `held`, each naming it (`to`). The owner may still answer
  any over the RPC. A sheet stored before has no `to`: its questions stay
  the owner's.
- The orchestrate plugin's option `subagents: "owner"` keeps the old rule:
  no new tools, no swap, a subagent's `ask_user_async` question is the
  owner's.

The TUI plugin draws, above the composer (the `session.composer.top` slot),
one line while the session or any of its subagents has questions open:

```
? 3 open questions · Cache store, Old endpoint, Test runner · shift+← /answer
```

With one question it reads `? 1 open question · <header> · assuming <assume> · shift+← /answer`;
parts drop from the right as the width shrinks, the hotkey last but one. `/answer`,
shift+← on an empty composer, or a click on the line (where the terminal
reports the mouse: the Mac terminal, Rex; `/answer` is underlined and the
line brightens under the pointer to say so) opens OpenCode's own question form (the one
its built-in `question` tool shows) in the composer's place: one form, in the
session on screen, holding every question it has open, from all its asks,
oldest first, then its subagents' (at any depth), each of which names who
asked: `implementor auth r1 asks: …` (the subagent's title, the description
it was started with, and its agent in parentheses when the title does not
name it, `asker.ts`). So the owner answers an orchestrate role's question in
the orchestrator's session, as they answer its own. shift+← is also the composer's
select-left: with text in the composer the key stays the composer's and
selects (the hotkey's layer sits above the textarea's and hands the key on);
with no question open it does nothing, as a click does. A click takes no key
from the composer, so it opens the form whatever the composer holds. A session that already has its form
pending gets no second, and opening is idempotent: while a form is being made
(a slow server) or shows, another click, `/answer` or shift+← does nothing
more. The form holds the questions open at that moment, read from the server
then, not the tray's last reading: a question answered meanwhile (in the last
form, on the digest page, in another TUI) never shows again, an open that
finds none says `Already answered`, and a form of ours whose questions all
closed is cancelled at the next open rather than shown. A submit answers the
questions still open; one closed meanwhile is left out, not a failed submit.

```
Background questions
Cache store  Old endpoint  Log format  Test runner  Submit
Which database should the cache use?
1. SQLite (assumed)
   one file, no server
2. Redis
3. Type your own answer
⇆ tab  ↑↓ select  enter confirm  n notes  ctrl+x dismiss  esc dismiss
```

Each question is a tab; its choices come with the assumed one first, marked
`(assumed)` in its label the way the built-in question marks a choice
`(Recommended)`. A choice that is both shows once, as `JSON (recommended,
assumed)`. The assumption names a choice when, ignoring case, spacing and a
`(Recommended)` mark, it is that choice's label or starts with it as whole
words (`8080, the dev default` names `8080`; the longest label wins). Picking
it answers with the choice's own label, which the agent reads as its
assumption. An assumption that names no choice is a choice of its own at the
top, marked the same. The last row
types an answer of your own. ctrl+x on a tab dismisses its question, keeping
the assumption, and moves to the next tab; until the submit the tab shows
`✓ dismissed · ctrl+x again undoes` and the Submit tab lists it as
`dismissed`, and ctrl+x on it again undoes it. On a form of one question
ctrl+x dismisses at once. (`esc dismiss` is the host's: it closes the form.)
Answer some, dismiss some, leave others blank, and submit once on the Submit
tab (a form of one question submits on Enter). The answers given to each
asking session go to it as one message, which names the questions dismissed beside
them (`q3 dismissed: your assumption stands (…)`); a submit that only
dismisses closes those questions and sends nothing, since the assumption
already stands and a message would wake an idle agent for nothing. To keep the
assumption and say something about it, pick the assumed choice with a note
(`n`): that is an answer, which the agent reads. A blank question stays open,
and Esc closes the form with all of them open. The form is the host's: its
submit is the host's `form.replied` event, which the server plugin reads (the
form's field keys are `ask_user_async:<id>` for the form session's own
questions and `ask_user_async:<session>:<id>` for a subagent's). The plugin is loaded once per
directory the server has open, and each copy hears only its own directory's
events (the fork scopes a plugin's `ctx.event.subscribe` to its location), so
the asking session's directory alone records a submit. Dismissing is a form action,
the fork's generic `Form.Action` (`key`, footer `label`, `value`, `mark`):
ctrl+x answers the tab with `ask_user_async:dismiss` (`form.ts`), and inside
the form it takes the key before the leader (ctrl+x is the default leader).
The RPC's `dismiss` drops one question the same silent way.

The answers of one submit go to the session that asked as one synthetic user
message, steered, so a running session reads it at its next step and an idle
one wakes, once. One answer reads:

```
Answer to your background question q1 (asked 2026-11-05T12:54:12.125Z):
Q: Which database should the cache use?
You assumed: SQLite
A: Redis
This differs from your assumption: revise the work that rests on it, and say what you changed.
```

(or `This is what you assumed: carry on.`). Several read:

```
Answers to your background questions q1, q2 and q4:

q1 (asked 2026-11-05T12:54:12.125Z): Which database should the cache use?
You assumed: SQLite
A: Redis
This differs from your assumption.

q2 (asked …): Should the old /v1 endpoint stay for a release?
You assumed: Keep it
A: Keep it
This is what you assumed.

q4 (asked …): …

Revise the work that rests on q1 and q4, and say what you changed; the rest are what you assumed.
```

(the last line is `Each is what you assumed: carry on.` when none differs,
and `These differ from your assumptions: revise the work that rests on …`
when all do). The transcript draws it as one notice,
`◈ answered · <question> → <answer>`, or `◈ answered 3 · <q> → <a> · …`;
its metadata is
`{ source: "questions", answers: [{ id, question, header?, assume, answer, matches }] }`.
The answers of a submit are recorded together, under the one message's id,
before it is sent, so the batch is closed before it goes (a later submit
takes a new id), and a message that did not go (the session refused it, the
server stopped) goes again under the same id with the session's next answer
or when the plugin starts; the session reads it once. Reading the open
questions sends nothing. A deleted or archived session's questions go, so
an ended subagent's do not linger in its root's tray.

When the answers went to a subagent, the root session of its tree (found by
walking `parentID` up) gets a notice too, a steer with `resume: false`: it
does not wake the root, which reads it at its next turn. A submit in the root
sends the subagents' answers first, so the root's own wake reads the notice.

```
The subagent implementor auth r1 had its background question q31 answered; the answer went to it:
Q: Which database should the cache use?
It assumed: SQLite
A: Redis (differs from its assumption)

The subagent revises its own work on it; this is for your record.
```

The transcript draws it as `◈ implementor auth r1's question q31 answered ·
<question> → <answer>`; its metadata adds `notice: { sessionID, asker }`. A
notice that cannot go (the root is gone) is logged and dropped; the answer
already reached the subagent.

The questions are kept in the plugin's storage (OpenCode's database), one
sheet per session. The TUI reads them over the `dotfiles-opencode.questions`
RPC (`open`, `answer({ sessionID, answers: [{ id, answer }] })`, `dismiss`),
again on its `changed` event and every 2 seconds.

The model (the domain files at the root of `mods/questions`): `question.ts`
is the `Questions` aggregate, deciding `Ask`, `AnswerQuestions`, `Dismiss`
and `Delivered`; `ask.ts` the tool's input, description and receipt;
`reply.ts` the answers' message; `form.ts` the form's fields and the answers
its reply gives; `tray.ts` the line; `hotkey.ts` when shift+← opens the form;
`model.ts` the `QuestionsModel` that keeps the sheets and sends the answers;
`asker.ts` names a subagent that asked.
It asks the `QuestionStore`, `Courier`, `Family` and `Changes` contracts in
`service.ts`, implemented in `opencode/` and `memory/`, with the laws in
`laws.ts`; `opencode/form.ts` opens the host's forms. `tests/questions.test.ts`
runs `scenarios/questions.ts` in real OpenCode, direct and from a kernel
cell; `tests/questions-locations.test.ts` runs `tests/questions/run.ts` with
two directories open on one server: one submit, one message, and no other
directory's copy logging the question already closed; then a root and its
subagent: the root's form answers the subagent, which wakes on the letter,
and the root reads the notice at its next turn; `cmd/questions/tui.test.ts`
checks the hotkey's binding on a stand-in TUI. `tests/question-scroll.test.ts`
runs `scenarios/question-scroll.ts` at a phone's size (45 by 25): a question
of sixty lines, through the built-in tool and through /answer, opens on its
first line, scrolls by wheel and PageDown (the transcript's page keys) to
its options, and the pick reaches the session. The scrolling is the fork's
form (`packages/tui/src/routes/session/form.tsx`, prime-look `0e620d7588`):
the session's dock gives way to the terminal's height and the form's body
scrolls in what it gets, so the plugin needs no change of its own.

Where it departs from gent: a subagent may ask (gent refuses it in a child
session), and its question shows in its root's tray and form; ids are per session,
not `<call>:<n>`, since every call from one kernel cell shares the cell's id;
`withdraw` is new; questions outlive a restart.

Orchestrate's roles (implementor, verifier, worker) are allowed
`ask_user_async` beside their deny-all rule (`PERMISSIONS` in
`scripts/agents.ts`): a role's question shows in the orchestrator's tray and
form, its answer wakes the role, and the orchestrator reads the notice.

## Wakes

`mods/wake` lets a session set itself an alarm or poll a command and be woken
by it. Its plugin is `cmd/wake` (`server.ts`;
Prime's dock draws the pending wakes, and its Wakes and
Monitors tabs list and cancel them over the `pending` and `cancel` RPCs,
a monitor's row with its newest check's output; the dock's job count and the
Jobs tab read the session's jobs over `jobs`, and kill one over `kill`). The server takes options: `backstop` (`"cron"`, the default, or
`"off"`, which holds the OS jobs in memory, for scenarios and tests), and
`bun` and `opencode`, those programs by path (default the `bun` on PATH, else
`~/.bun/bin/bun`, and `~/.local/bin/opencode`).

The server adds five direct tools (a kernel cell calls them as
`tools.wake(...)` and so on); `job` is in [Jobs](#jobs) below:

- `wake({ afterSeconds | at, everySeconds?, mode?, note, newSession? })` sets
  an alarm on this session, at most a year ahead. `everySeconds` (at least 60)
  repeats it until cancelled. `mode: "notify"` fires without starting a turn:
  the session reads it at its next turn, and the user sees it meanwhile.
  `newSession: { directory?, prompt }` starts a fresh session there at the
  time instead, with `prompt` as its first message.
- `monitor({ command, cwd?, intervalSeconds?, until?, timeoutSeconds?, note, repeat? })`
  runs `command` every `intervalSeconds` (default 30) until its stdout matches
  the regular expression `until` (without it, until it exits 0), or until
  `timeoutSeconds` (default 1800, at most 86400) pass, and then wakes the
  session with the outcome and the last output. With `repeat` it keeps
  checking after a match, until `timeoutSeconds` (default 86400, at most 30
  days) or `wake_cancel`: `repeat: "match"` wakes on each new match (a match
  after a check that did not match), `repeat: "change"` each time a matching
  check's stdout differs from the last matching one's (the first match is the
  baseline; `stepOf` in `wake.ts`). Each such fire is short: `⏰ Monitor <id>
  changed (fire 2): `<command, cut to 80>`.`, how it goes on, the note and the
  output's tail; the deadline ends it with `⏰ Monitor <id> ended: …`. What a
  repeat keeps between checks (`matching`, the stdout's fingerprint `seen`,
  its `fired` count) is stored on the entry, so a restart neither fires an
  old match again nor loses the baseline.
- `wake_cancel({ id })` cancels one; `wake_list({})` lists the pending ones
  and the notices not yet read.

The receipt names the id and the time:

```
Alarm w5tap1r set: it wakes this session at 2026-11-05T15:11:40.891Z (in 3s).
End your turn now unless there is other work: the alarm starts a new turn with your note.
```

A fire goes to the session as a synthetic user message, steered, so a running
session reads it at its next step and an idle one wakes (a notice does not
wake it):

```
⏰ Wake w5tap1r fired: the alarm you set at 2026-11-05T15:11:37.891Z, due 2026-11-05T15:11:40.891Z.
Note: ALPHA: check that the build finished
```

A monitor's says `⏰ Monitor <id> matched: `<command>` printed a match for /…/ after N checks.`
(or `timed out`), where and how often it checked, the note, and the last 2000
characters of its output. A fire that went a minute or more after its time
says so: `It fired 2m late: no OpenCode server was running at <time>, so it
went when one started.` The transcript draws a fire as one notice,
`◈ wake <id> · <note>` (`notice`, `monitor <id> matched`, `· 2m late ·`); its
metadata is `{ source: "wake", id, kind, mode, setAt, tick, firedAt, lateMs }`.

### Latches

A latch is a third kind of entry: a subagent start that orchestrate's pace
or the Sabbath holds (see [Pace and effort](#pace-and-effort)). Orchestrate
asks the server's `latch` RPC with the routed call (agent, description,
prompt, model), what holds it, its reason, `opensAt` and `recheckAt`. The
server keeps the entry under the parent, then makes the child session
(`parentID` the parent, the agent, the description as its title) without
prompting it, and marks the child's `latch` metadata, which the subagent
rows read. At `recheckAt` (never sooner than a second from now, never later
than `opensAt`) it asks orchestrate's opener (`dotfiles-opencode.wake.opener`,
`open`) to decide it again:

- `held`: it waits again, with the answer's reason and times, and its mark
  says so.
- `opened`: the entry goes; orchestrate has started the subagent in the
  background on the child, and its result wakes the parent as any
  background subagent's does.
- `failed`: the entry goes, the mark reads failed, and the parent gets a
  letter saying why.

An opener that cannot be asked (orchestrate not loaded yet) is asked again 5
seconds later. A latch survives a restart or downtime as an alarm does: it
is kept in storage, armed on start, fired at once when overdue, and has an
OS job at `opensAt`. Latches do not count toward the 20 pending entries.
`wake_list` lists one as
`<id>: latch · the worker subagent "<description>" (sessionID: <child>) · held by the pace: <reason> · opens <time> (in 6s)`;
`wake_cancel` drops it, and its child's mark reads cancelled. A deleted
parent or child takes it.

Prime's dock (see Prime) shows, after the shells, one item while the session
on screen has alarms or monitors pending or notices unread. A latch is not
counted there: it shows as its subagent's row instead.

```
2 wakes · 1 monitor · 1 notice
```

`next` is the soonest alarm in local time (a weekday or a date when not
today); with only monitors it reads `until <deadline>`. Parts drop from the
right as the width shrinks. It reads the wakes RPC (`dotfiles-opencode.wake`,
`pending`) on its `changed` event and every 2 seconds.

Entries are kept in the plugin's storage (OpenCode's database). On start, and
after a reload, the plugin arms its directory's entries and fires at once the
ones that came due meanwhile. A fire is recorded under its message id before
it is sent and settled after, so a reload or a resend delivers it once; a
fire that failed goes again 30 seconds later, and one whose session went is
dropped. A deleted session's entries go, with their checks and OS jobs. At
most 20 entries wait per session.

A monitor's check runs as its own process: `/bin/sh -c <command>` in a new
process group, without `BASH_ENV` or `ENV` (so no shell startup file runs),
at most 60 seconds per check, keeping the last 64 KB of its output. Cancel,
the deadline and a deleted session kill its group.

### The OS backstop

A timer fires only while a server runs, so each entry also registers an OS
job through `Bun.cron`, titled `opencode-wake-<id>`: a launchd agent on macOS
(`~/Library/LaunchAgents/bun.cron.opencode-wake-<id>.plist`) or a crontab
line marked `# bun-cron: opencode-wake-<id>` on Linux; no other crontab line
is touched. A job runs at the first whole minute at or after the entry's time
(an alarm's, or a monitor's deadline). A repeat whose period cron can say
exactly (minutes dividing an hour, hours dividing a day, a day, a week) gets
a recurring job; any other entry gets a one-shot for its minute, set again
after each fire.

The job runs `cmd/wake/backstop.ts` with a bare environment, carrying only
`HOME`, the `XDG_*_HOME` variables, `OPENCODE_CONFIG_DIR` and `OPENCODE_DB`.
It reads `$XDG_STATE_HOME/opencode/service.json` and probes the service; when
nothing answers it runs `~/.local/bin/opencode service start` and waits for
it. Then it calls the wakes RPC's `due({ id })` in the entry's directory, and
the server fires the entry, as its own timer would have, under the same
recorded message id: a job that runs after the timer fired delivers nothing.
The server removes the job once the entry fired or went; a job whose entry
is already gone has nothing to fire. A fire at or past the job's minute
(often the start the job itself brought up, which fires the late entry
before the job's call lands) removes the job a few seconds later, since
removing a running launchd job kills it mid-call. Each run appends a line to
`$XDG_STATE_HOME/opencode-wake/backstop.log`. On start the plugin removes the
`opencode-wake-*` jobs that no entry names.

A job may fire weeks after it was set, when the build whose plugin tree set it
is pruned. So a job's entry file names the script through the share
directory's `current.plugins` link (the installed build's tree, moved with
each install record) whenever the plugin runs from a tree and the link holds
the script (`mods/wake/cron/backstop.ts` `stableScript`); a job set from a
checkout names the checkout's. Each start's listing points an entry file
written before this at the link too (`relinked`). A `job`'s runner is the
opposite: it starts at once as `bun <tree>/opencode/cmd/wake/job.ts`, so the
prune keeps that tree while it runs, and it ends on the code it started with.

The job calls the server rather than `opencode run --session`: `run` would
add a prompt of its own, under an id the entry never recorded, so a fire the
timer also sent would arrive twice. When a job cannot be registered the tool
still sets the entry and says so (`No OS backstop was set (…): it fires only
while an OpenCode server runs.`).

The model (the domain files at the root of `mods/wake`): `wake.ts` is the
entries and the RPC, `message.ts` the letters and receipts, `tools.ts` the
tools' inputs and descriptions, `backstop.ts` the jobs'
names and schedules, `latch.ts` the latches, their RPC and the child's mark,
`model.ts` the `WakesModel` that keeps, arms, fires, opens and settles. It asks the `WakeStore`, `Courier`, `Checks`, `Backstop`,
`Opener` and `Changes` contracts in `service.ts`, with the laws in `laws.ts`, implemented
in `opencode/` (the plugin's storage, the session inbox), `process/` (the
checks), `cron/` (Bun.cron and the job's side) and `memory/`.
`tests/wake.test.ts` runs `scenarios/wake.ts` (an alarm, a notice, a monitor,
a cancel and a plugin reload) and `scenarios/wake-downtime.ts` (an alarm due
while the server was stopped) in real OpenCode; `tests/prime-latch.test.ts`
runs `scenarios/prime-latch.ts` (a latch held, held again, opened, and its
result waking the parent).

A fire that went late still starts a turn and says how late; there is no
automatic resume of the turn the alarm interrupted; the monitor's period is
`intervalSeconds`; tool names take `_`, never `.`, which Anthropic refuses.

A subagent, and so each of orchestrate's roles, is refused: a role answers to
the session that started it and ends with it, so it waits on CI with a
background shell, and its parent (or the root) sets the wake. The root
sessions, the orchestrator included, use them for every wake-up; `okra
schedule` is no longer needed for that.

### OpenCode's automations are off

OpenCode's own automation tools (`automation_create`, `_list`, `_pause`,
`_resume`, `_delete`, offered under the top-level `automations` config key, on
by default since upstream cb82da7cde (2026-11-20; before it the
`experimental.automations` flag, renamed from `experimental.schedules` and its
schedule tools on 2026-11-16; the old keys now only warn)) fire an automation by prompting its session
with its whole action: a real user message each
time, kilobytes for a watch that fires on every change. The wake plugin takes
them out of the registry for every agent (`AUTOMATION_IDS` in
`mods/wake/automations.ts`, by both ids a fork gives them: `automation_*`
since upstream 2002222d13, `opencode_automation_*` before it; as the work
plugin takes the worktree tools), so a wake
(`at`, `everySeconds`), a monitor (`until`, `repeat`) or the `pr` tool's watch
does that work as a short synthetic notice. Cron and time zones are not
carried over: no active schedule used them (both machines, 2026-11-06). The
host's `/automation` command, which tells the model to call those tools, comes
from the same built-in plugin (`opencode.tool.automation`); a plugin cannot
remove a command, so `bun run daily` turns that plugin off in the server
config (`-opencode.tool.automation`, `BUILTIN_AUTOMATION_OFF` in
`scripts/daily.ts`, which also drops the retired `-opencode.tool.schedule`),
and neither the tools nor `/automation` are offered. Stored automations and
their API stay the host's.

`bun scripts/migrate-schedules.ts` moved the active schedules over once, before
upstream's rename (it reads the retired schedule rows and API): for
each it plans the equivalent wake or monitor for its session (the mapping is
in the script's header), writes a prompt over 200 characters to
`$XDG_STATE_HOME/opencode-wake/schedules/<id>.md` and points the note at it,
and prints the plan. `--apply` sets each entry over the wakes' `set` RPC
(`{ sessionID, wake } | { sessionID, monitor }`, the tools' rules) and pauses
the schedule; what has no equivalent (cron, a Code Mode check, remaining
runs) is skipped and named. `--rows <file>` reads another machine's rows
(the script's `QUERY` through `sqlite3 -readonly -json`).
`tests/wake-repeat.test.ts` runs `scenarios/wake-repeat.ts` in real OpenCode
with `automations` on and the built-in automation plugin off: no
request offers an automation tool, the server lists no `/automation`, and a
`repeat: "change"` monitor wakes the session once per change of a file.

### Jobs

`job({ command, cwd?, note, heavy?, timeoutSeconds? })` runs a long command
outside the OpenCode server, so a server restart leaves it running, and wakes
the session when it ends. Use it instead of `nohup`, `setsid`, `systemd-run`
or a background shell for anything past a few minutes, and instead of
polling with `ps`; then end the turn. A subagent may run one too, and waits
for it with `action: "wait"`, since its turn's end hands back to its parent.

- It runs as `/bin/sh -c <command>` in its own process group, its stdout and
  stderr to `$XDG_STATE_HOME/opencode-job/<id>/log`, under a runner
  (`cmd/wake/job.ts`): a `systemd-run --user --unit opencode-job-<id>` unit on
  Linux (a detached process when the user manager refuses, with a warning in
  the receipt), a detached session and process group on the Mac. A `heavy`
  job runs as written, as every job does; past `timeoutSeconds` (default a day, at most 7) it is
  stopped with SIGTERM, then SIGKILL 10 s later.
- Lines the command appends to the file `$JOB_DRIP` names reach the session at
  most once a minute, without starting a turn; the rest ride on the end
  letter. `$JOB_ID` is the job's id.
- Its end steers a letter with the exit code (or the timeout, kill or signal),
  the duration, the progress, the log tail and the note. The runner asks the
  service at once (starting it when none runs, unless `backstop: "off"`); the
  server also looks every 10 s, and a start finds one that ended while none
  ran, saying how late. A runner gone without an exit (a reboot) reads lost.
- `job({ action: "check" | "wait" | "kill", id })` reads it, waits up to `ms`
  (default 10 min, at most 60), or stops it; a `wait` or `kill` that sees the
  end takes the letter's place. `job({ action: "list" })` lists the session's
  jobs. `wake_cancel` refuses a job id and names the kill; a deleted session's
  jobs are killed. At most 20 jobs per session.

```
⏰ Job j3k9x0a exited 4 after 4s: `bun run gate`.
It ran in /work/app from 2026-11-06T15:11:37.891Z to 2026-11-06T15:11:41.902Z. Log: ~/.local/state/opencode-job/j3k9x0a/log.
Note: KAPPA: read the result
Log tail:
...
```

`tests/job.test.ts` runs `scenarios/job.ts`: a job whose end wakes the idle
session, and a killed one that wakes nobody.

## Image

The `image` tool (`cmd/image`, over `mods/image`) makes or edits an image. It
is ours, ported from okra's image code, and replaces OpenCode's
`experimental_image_generate`, which the plugin takes out of the registry: one
image tool, always offered, so the tool list never changes in a session, and
no silent third-party default for a Claude session.

```
image({ prompt, images?, path?, size?, format?, paid?: { model: "flare" | "sunburst", quality?, background?, n?, mask? } })
```

- **Subscription (default).** The ChatGPT subscription's image tool through
  the Codex backend (`codex login`'s `~/.codex/auth.json`, read on each
  request), the main model the newest `gpt-<n>-sol` OpenCode lists for
  `openai`, falling to the next when the backend refuses one. No cost past
  the plan. `size` is a request the backend may change; the letter says so.
- **Paid.** The OpenAI Images API (GPT Image 2.5 Flare or Sunburst), only when
  the call sets `paid`; `images` are then the sources to edit. The key is
  `OPENAI_API_KEY`, else `$XDG_DATA_HOME/opencode-image/openai.key` (0600),
  stored with `<key> | bun cmd/image/key.ts set --stdin` (never printed;
  `bun cmd/image/key.ts status` says whether one is there). With no key the
  paid route answers `AUTH_MISSING`.
- The call asks the `image` permission with the route as its resource
  (`subscription`, or `paid: gpt-image-2.5-flare, quality high, n 1`), so a
  rule can deny the paid route; nothing forces a prompt.
- It runs as a [job](#jobs) of the session, started over the wakes' `set` RPC
  (`cmd/image/run.ts` on a request file kept beside the images), so a server
  restart does not kill it. The call answers at once with the job's id, the
  path and the route; the end letter carries the saved path, its size and the
  route, or the failure's code and fix. Default path:
  `<tmp>/opencode/images/<sessionID>/<prompt-slug>-<id>.png`.
- The plugin adds the `image` skill from `mods/image/SKILL.md`.

`cmd/image/server.test.ts` is the seam; `tests/image.test.ts` runs
`scenarios/image.ts` in real OpenCode against a fake Codex backend and a fake
Images API: a direct subscription call with an image model offered (OpenCode's
own tool absent from every request) and the skill loaded, then a paid call
from a kernel cell. `SCENARIO_LIVE=1` (direct run only, by hand) makes one
free image on the real `codex login`.

## Memory

`mods/memory` gives the agent a long-term memory of short notes, kept in one
SQLite file per host (`$XDG_STATE_HOME/opencode-memory/memory.db`, else
`~/.local/state/…`; the Mac and the workbox each have their own, no sync). Its
plugin is `cmd/memory` (`server.ts`); the design and what it took from
Anthropic's "components of agent memory" and OptMem is in
[`notes/memory.md`](notes/memory.md).

A note is one line of at most 400 characters with up to 8 tags, kept
`global` (about the user, true in every project) or `project` (OpenCode's
project id, which every clone, worktree and workspace of a repository shares). The
server adds three direct tools (a kernel cell calls them as `tools.memory_save(...)`):

- `memory_save({ text, scope?, tags?, id? })`: `scope` defaults to
  `project`. A note whose words are at least 60% the same (Jaccard) as a note
  of its bucket updates that note instead of adding one (`Updated #1 (global),
  which said nearly the same: "…"`); with `id`, it corrects that note. Its
  description says what is worth saving (the user's facts, preferences and
  corrections, the project's conventions, hard-won fixes) and what is not
  (task state, plans, what the repository already says, secrets).
- `memory_search({ query, limit? })`: the project's notes and the global
  ones, by FTS5 rank (porter stemming), at most 25.
- `memory_forget({ id })`.

A subagent searches but does not save or forget (OptMem's rule: it cannot judge
what is already known); its refusal tells it to put the fact in its answer.

**The digest.** At a session's first request the plugin picks the notes it
starts with: the highest by `(1 + log2(1 + uses)) · ½^(days since updated / 60)`,
at most `digestNotes` (30) whose lines fit `digestChars` (4,000 characters,
about 1k tokens), laid out global first, then the project's, by id, under a
`# Memory` heading. It goes last in the system prompt through the `context`,
`compaction` and `generate` hooks, and is kept in the file per session, so
every request of the session that resends its conversation (a compaction's
summary request included, and after a server restart) carries the same block
and the cached prefix holds (a summary request without it read only the tools
and the system blocks before it: about 6–26k tokens of a 130–330k prompt in
the ledger of 2026-11-08, `tests/compaction-prefix.test.ts`);
a note saved mid-session shows from the next session on. A session with no
notes keeps an empty one. `uses` counts searches and repeated saves; `shown`
counts digests and never ranks, so the injected notes cannot keep themselves
in place. `used` is the last time either happened.

Options: `path` (the file), `digestNotes`, `digestChars`.

**The CLI** reads and edits the same file, for the weekly dream or the owner;
reading there counts no use:

```
bun opencode/cmd/memory/cli.ts list|search|show|add|edit|merge|forget|projects|stats [--db <file>] [--json]
```

`stats` gives each note's uses, showings, dates and idle days, the notes idle
30 days or more (`--stale-days`), pairs of one bucket at least 40% alike, and
each project's digest fill (what it holds of what its sessions see, and its
size). `projects` maps project ids to the directories their notes were saved
in, for `add --scope project --project <id>`.

Transcripts are not copied: they stay searchable in OpenCode's own database.
`tests/memory.test.ts` proves it in real OpenCode on the scripted model.

## The code kernel

`mods/kernel` gives the model a `kernel` tool, `{ code, description?, reset? }`.
`description` is a few words in the present tense saying
what the cell does (`Merge the skill-dollar worker`), for the transcript;
the tool's input schema and its text ask for one whenever a cell calls tools
or changes anything. It is optional, so calls made before it still decode. It runs TypeScript in one Bun process per session, so
top-level bindings persist from call to call, and returns what the code
printed, then its last expression's value. Its options are `idleMs`,
`timeoutMs`, `viewChars`, `codeOnly`, `direct` and `denyExecute` (below). An absent
option takes its default. A malformed one stops the plugin at setup, with a
message that names it.

Code only, as Prime Agent's REPL: the kernel registers as the agent's
runtime (the fork's `options.runtime`), so the model is offered the kernel
alone, and its description lists every other tool on one line, sorted by
name, as `tools.<name>(input: …): <first sentence>`. The rest of a tool's
words are disclosed in a cell: `tools.docs(name)` gives its full description
(with how it differs in a cell, such as the shell's live handle) and its input
schema, and `tools.docs.search(query)` ranks the tools by a query with BM25 (`bm25.ts`; a tool's name weighs above its description, an exact name comes first), each with
its first sentence; the description tells the model to read a tool's docs
before its first call. Both are kernel built-ins, not tools, so they never
change the definitions.

Beside the kernel the model is offered the tools `direct` names, each with
its own definition (the fork's `options.runtime.direct`); by default the
memory tools, `memory_save`, `memory_search` and `memory_forget`. With the
kernel alone, Haiku never saved a note in the memory eval (0 of 21 facts in 7
episodes, `notes/memory-eval.md`, round 2), and production saw 4 saves in 105
sessions; offered directly, it saved 49 of 66 and 9 of 15. A direct tool
the agent may not use is not offered. The kernel's list leaves them out
(their definitions already carry their words, and a copy would cost tokens
on every request) and its text says the tools beside it are called directly;
a cell still calls them as `tools.memory_save(…)`, and `tools.list()` and
`tools.docs` still name them. `direct: []` makes the kernel the only tool
again.

The description is frozen per session at its first request (`frozen.ts`), so
the tool definitions at the front of the cached prompt keep their bytes for
the session's life: an MCP server that connects or reconnects, a plugin that
reloads, or a tool that leaves would otherwise rewrite the first segment of
the prompt and write all of it to the cache again. The runtime still reaches
every live tool; the request hooks (`context`, `compaction`, `generate`) put
the session's frozen text back in place of the live one, and a change in the
tools since the session was last told is announced once, as a synthetic
message that waits for the session's next step (`resume: false`), naming each
new tool with its first sentence and each gone one, whose call now throws.
The direct tools are frozen with it: a session's requests carry the direct
tools its first request carried. A request hook can drop a tool but not add
one, so a direct tool that joins mid-session (the memory plugin loading late)
is dropped from the definitions, reached only from a cell, and announced as
the others are; a new session is offered it. One that leaves is gone from the
definitions until it comes back.
The entry lives in the plugin's storage under `kernel-catalog:<sessionID>`, so
it holds across a kernel or server restart, and goes with the session. A
subagent is its own session and freezes its own. A change in the kernel's own
words (its text or limits) refreezes a session once. Inside the code,
`await tools.<name>(input)` runs that tool through OpenCode's registry with
the kernel call's context: permissions, abort and the
`execute.before`/`execute.after` hooks apply as for a direct call, so
`tools.subagent` passes orchestrate's role guard, pace hold and Sabbath stop.
Deny `kernel` to an agent to give it its usual tools. After each call the
bindings are stored with the session, so a worker that timed out, crashed,
went idle or came back after a restart starts with them; `reset: true` drops
them. Top-level imports, function and class declarations, and `const`/`let`/`var`
bound to a function or class expression are kept as their TypeScript source
(parsed with oxc) and run again first, imports before declarations, the latest
declaration of a name winning. Every other binding is a structured clone
(cycles, BigInt, Map, Set, Date, RegExp, typed arrays, errors, and instances of
the kept classes with their prototype back; 16 MiB per binding, 256 MiB in all).
Closures made inside a function, instances of classes with `#private` members,
and live objects such as promises are not stored: the call names each one it
left out and why. The worker is the running OpenCode binary acting as Bun
(`BUN_BE_BUN=1`), so it needs no separate Bun install.

To look at an image, a cell calls `attach(...paths)`, as Prime Agent's
`attach_image`: each path, resolved against the session's directory, is
recorded (32 per cell at most), and the call answers "attached N images: …".
Only the paths cross the worker's pipe. After the cell the plugin reads each
file, sniffs PNG, JPEG, GIF or WebP from its first bytes, and adds it to the
result as a `data:` URI file part after the text; OpenCode resizes it to the
model's limits. A missing file, a non-image or one over 20 MB is a
`[not attached: <path>: <reason>]` line in the text. A cell that throws
attaches nothing. An image in a nested tool's result (`tools.read` on a PNG)
reaches the cell as `{ type: "image", mime, name?, note: "not shown; call
attach(path) to see it" }`, never as base64.

| Option | Default | Effect |
| --- | --- | --- |
| `idleMs` | `1800000` (30 min) | Kill a session's worker after this long without a call. Its stored bindings stay. |
| `timeoutMs` | `30000` | One call's compute limit, paused while its tool calls run. Past it the worker is killed. |
| `waitMs` | `120000` (2 min) | One cell's waiting bound: how long its tool calls may be in flight in all. Past it the cell is cut (below). |
| `atBound` | `"detach"` | What a cut does with the calls still in flight: `detach` keeps each running as a handle; `interrupt` stops each, saying it may have run. |
| `askMs` | `600000` (10 min) | In `interrupt` mode, the most the waiting clock stands still while a permission ask is open. |
| `viewChars` | `8000` | Characters of output the model sees per call: the head and the tail. The worker keeps 64 KiB at most. |
| `codeOnly` | `true` | Make the kernel the agents' only tool, as above. `false` offers it beside the direct tools. |
| `direct` | `["memory_save", "memory_search", "memory_forget"]` | With `codeOnly`: the tool ids offered beside the kernel with their own definitions, left off its list. Needs the fork's `runtime.direct`. |
| `denyExecute` | `true` | Without `codeOnly`: deny code mode's `execute` to every agent, so the kernel is the only code tool and every other tool is offered directly. |

No cell holds its session past its bounds. A cell whose tool calls are in
flight longer than `waitMs` in all is cut: the worker answers with what the
cell bound and is retired, and the call answers at once. With `atBound:
"detach"` (the default) each call of any tool still running is kept as a
handle in the wakes' registry (`[still running, each a handle whose end wakes
this session: webfetch → h_…]`); the call runs on, and its end wakes the
session once, with a letter that carries its value when the value's JSON is
at most 200 characters (`VALUE_CHARS`), else says how long it is and to read
it with `await tools.handles.get("h_…")`. A later cell reads its handles with
`tools.handles.get(id)` and `tools.handles.list()`, waits for one with
`tools.handles.wait(id)` or `tools.handles.wait({ id, ms })` (at most `ms`,
never past its own bound), and stops one with `tools.handles.cancel(id)`; each
also takes `{ id }`. A kept shell call's status names the newest line its shell
wrote, read from the shell's output file. With no wakes plugin to record
a handle the call is stopped instead, and the answer says so. The owner's stop
of a session at rest publishes nothing a plugin sees (host law HL1c), so a
kept call outlives that stop until it is cancelled or ends. The orchestrate
roles (implementor, verifier, worker) are allowed the kernel, so a subagent
runs cells as a root does.

No side request keeps a waiting session's prompt cache: the session's own next
request does (`mods/kernel/status.ts`). While a session waits on running calls,
a cell waiting at its bound or handles running while the session is idle, it
gets one status of each running call before its cache lapses since its last
request (the cache mod's `clock`): at 270 s on a five-minute cache, at 55
minutes on an hour's, roots too. The status names each call's tool and handle,
how long it has run and its newest line of output when its tool reports one,
and says plainly that nothing is asked but to keep waiting. A waiting cell
answers with it (cut reason `status`, its calls kept as handles whatever
`atBound` says); an idle session gets it as a wake. Nothing is sent while
nothing runs, and each request of the session restarts the clock.

Without `codeOnly` a cell's call runs the tool's own `execute` and skips
those hooks, which only the registry triggers, so the kernel then offers no
`subagent` and no `shell` (the guard's hook); start agents and run commands
with the direct tools. `denyExecute` reaches agents
that plugins define; an agent defined only in a config file arrives after the
plugins' transforms and keeps code mode.

Each kernel call records the calls its cell made through `tools.*`, in order,
as `metadata.operations` (`operations.ts`): each one's tool, its input's scalar
fields (strings cut to 400 characters), whether it is running, completed or
failed (with why), the head of its output (2,000 characters) and the result
metadata a transcript reads (`exit`, edited `files` with patches cut to 4,000
characters, a subagent's `sessionID`, a background shell's `shellID` and
whether the host moved it there, `backgrounded`, and a shell handle's `id`,
which tells Prime to drop the handle's header line from the row). At most 100 are kept and the rest
counted in `dropped`. The record is published through the call's progress
while it runs and kept in its result, also when the cell fails; it stops
changing once the call ends. Prime draws a kernel call as these calls, with
fx's header and rows (`Read 2 files · ran 2 commands`, `├ Read a.ts, b.ts`),
never as its code; a call with no record names the tools its code calls
(`Ran a cell calling read, shell`; record-less cells side by side fold into `Ran 3 cells calling shell, write`).
A cell that gave a `description` has it as its group's header instead of the
counts, in the normal text colour and cut to the width (the failures and
cancels after it), over the same rows, even when it made one call; a cell
without one draws as above. `tests/prime-kernel.test.ts` runs
`scenarios/prime-kernel.ts` for both.

The model (the domain files at the root of `mods/kernel`):

- Facts: `KernelReset`, `KernelStarted` (with the bindings it restored),
  `CellRan` (the cell's output, its display, the bindings it bound that the
  store left out, whether its bindings were stored, and the files it
  attached), `KernelLost` (why
  the worker went) and `KernelStopped` (idle or deleted).
- Commands: `ResetKernel`, `StartKernel`, `RecordCell`, `LoseKernel` and
  `StopKernel`. A cell that throws and a worker that dies are facts, not
  rejections: the model reads both as the tool's error.
- Aggregate: `KernelSession` (`session.ts`, with its commands and facts),
  keyed by the session. Every command goes through its `decide`; its state is
  whether a worker runs. The handlers are `model.ts`.
- View: `CellAnswer` (`answer.ts`), a fold of one call's facts into what the
  model reads: the notes (`[kernel reset]`, `[new kernel; restored …]`,
  `[not kept across restarts: …]`), then the output, cut to `viewChars`.
- Values: the tool's description and input (`description.ts`), the tools a
  cell reaches and how the model reads them (`tools.ts`), the output's head
  and tail (`output.ts`), the limits (`limits.ts`), an attached image, why a
  path was not attached and the reply they make (`attachment.ts`), and the
  worker protocol:
  its frames as schemas (`frame.ts`) and their framing on the pipes
  (`wire.ts`).
- Contracts (`service.ts`, with their laws in `laws.ts`): the worker
  processes (`Workers`), the stored bindings (`Snapshots`), sessions and
  agents' rules (`Sessions`), the attached files' bytes (`Files`), and the
  call's tools (`Toolbox`, provided per call: the runtime's, else the
  registry's). `worker/` implements `Workers`; `filestore/` implements
  `Files` over `node:fs`;
  `opencode/` implements `Snapshots`, `Sessions` and `Toolbox` over the
  plugin context; `memory/` holds the in-memory `Sessions` the seam test
  uses. `cmd/kernel/server.ts` is the plugin and the only composition root.
- The worker itself (`worker/program.ts`, with `codec.ts` and
  `declarations.ts`) is a separate Bun program: it imports only `node:`,
  `bun:` and `oxc-parser`, and from the domain only types and the
  Effect-free `wire.ts`, `output.ts` and `limits.ts`.

The aggregate's state lives in memory, as the worker does; a new process
starts every session with no worker. What persists is the worker's
bindings, stored after every call under `kernel:<sessionID>` in the
plugin's storage as `{ bindings: [{ name, value }] }`, the shape every
earlier version wrote, so stored sessions keep restoring. A deleted
session's entry is removed. The compute limit and the idle timer read
Effect's `Clock`; the worker's own clock stops while its tool calls run.

## Opus, latched when held

Every role is an OpenCode subagent; its model is the config's.
`bun run daily` binds every role (implementor, verifier, worker)
to the newest Claude Opus. No role has a fallback: a new start the pace
holds latches on its own model and opens on it.

| Opus | The start |
| --- | --- |
| admitted | starts on Opus |
| held | latches, and opens when Opus opens |
| Sabbath | latches until work resumes |

Verification runs only on Claude Opus. The guard honors an explicit Opus
model, refuses Codex with the allowed form, and never inherits Codex from a
parent. A held verifier latches on Opus, including a follow-up to its existing
child.
No Codex bridge, MCP server or thread tools are involved.

The planner role is retired (owner, 2026-11-28): the orchestrator plans each
unit itself, writing its goal and Done line, and a unit goes straight from
implement to verify. A config an older install wrote with orchestrate's
`planner: { model }` option still loads; the option is ignored.

## Pace and effort

A new subagent passes `dotfiles-opencode.pool`'s `pace` RPC in the
`tool.execute.before` hook. Follow-ups keep running. Models outside the
pool and unavailable pace RPCs fail open, as the Claude hook does for an
unreachable host.

To see what admitted a start, read its event row in the host's ledger (`orchestrate query -sql "SELECT kind, summary FROM event_log WHERE kind IN ('subagent-call','latched','denied')"`). A new subagent's `subagent-call` or `latched` row carries the pool's answer as `pace=ok|held|failopen`, and the Codex admission's as `codex=…` when it is asked. A follow-up asks no pace and records none.

The shared Claude `budget.ts` scans `~/.claude/projects` transcripts, so it
cannot measure OpenCode's load or estimate its agent costs. Instead, this
pool reads provider quotas, including spend by other harnesses on the same
accounts. Each usable account follows its own weekly cycle: a 99% even
weekly allowance plus five percentage points of leeway. The pace pools only
positive room on accounts that can serve the requested model now; an
exhausted, refused, or ahead-of-pace account cannot cancel another account's
room. With one usable account, admission is exactly that account's pace.
Ordinary requests go only to accounts within their own line, including when
moving a cached session. A 5-hour window at 90% used of 100%, or a week at
99% used of 100%, still holds that account. Fleet starts not yet reflected
in the readings count once against the usable room.

`bun scripts/verify-pool-pace.ts` checks this rule with Quint 0.34.0 and
Apalache, rejects four broken policies, and replays generated snapshots
against the TypeScript admission function. The model's bounds and its
source coverage are in `.claude/skills/verify-pool-pace/SKILL.md`.

Every usage figure the owner or an agent reads (the pace's hold reasons and
latches, the reset claim notices and claim log, `pool_push` plan and status,
the sidebar and the `/pool` pane) is the share of the window USED, out of
100%: `70% used of 100%`, or `70%/100% used` where space is tight. A
threshold says the line it holds at (`holds at 90% used of 100%`), a reset
claim each window's use before and after (`5h 100% used of 100% → 0% used`),
a rate the use per hour (`uses 0.85% of a week per hour`), and a figure over
several accounts their average. Never a bare `X%`, and never room, left or
remaining as a percent. The `/pool` pane says `used` once, on each pool's
line (`58% used`); below it each figure sits beside its bar, whose fill is
the share used. `mods/pool/usage-text.ts` holds the wording, and
`cmd/pool/usage-wording.test.ts` lists every kind of message with its text.

A held start latches (see
[Opus, latched when held](#opus-latched-when-held));
it is not refused. The wakes keep the latch (a
`latch` entry, see [Wakes](#wakes)) and make its child session at once,
with the agent and the description as its title, but send it nothing. The
call answers at once, foreground or background, and a kernel cell's
`tools.subagent` gets the same answer as a value: the subagent is latched,
why, when it opens (UTC and local time), its session and latch ids, and
that its result will wake the parent. At its time the wakes ask
`openLatch`, which decides it again on the same rules. Still held, it
latches again with the hold's new reason and time. Admitted, it starts in
the background on the child, with the original agent, description, prompt
and model, and its result wakes the parent as a background subagent's
does. A pace hold is decided again at the time it opens or within
`PACE_POLL_MS` (120 seconds), whichever is sooner; the Sabbath's at the
time work resumes. A follow-up to a latched child is refused
(`StillLatched`) until it opens. `wake_list` shows a latch, and
`wake_cancel` cancels it. With no wakes plugin to keep a latch, the call is
refused with the hold's reason and the time it opens (`PaceHeld`).

With the `now` option the rules run on that fixed clock, the pace's times
included, while the wakes keep the system's. A latch's times are moved onto
the system's clock by how far the fixed clock is behind it when they are
handed over.

Cost of this choice: this is quota pacing, without Claude Code's calibrated
per-role cost prediction, fair ticket queue or Sabbath-adjusted working-hour
budget.

A provider the pool measures but does not place goes in the pool's `paced`
option (daily sets `paced: { openai: "openai" }`). OpenAI's pace is then the
ChatGPT account's own usage, the same numbers Codex CLI's `/status` shows:
the `wham/usage` endpoint, then the `x-codex-primary/secondary-*` headers and
`codex.rate_limits` frames on each response
(`mods/pool/chatgpt/usage.ts`). The account counts every place it is spent,
this host or another, OpenCode or Codex CLI. OpenCode selects its active
login; the pool does not switch it. The pool can turn down a known durable
hold during routing without reading usage. That early answer never admits a
send: the pool checks the active OAuth login against the hold store at the
concrete HTTP request or `response.create` frame, including on a socket
another Step already used. Each check admits only that send; a retry must
check again even when it retains the Step ID. Other frames are not gated:
a new hold does not cut off a running stream. Hard holds and spent windows
apply at the wire; the spend-evenly target and sign-in scope checks do not
re-run there. The check does not fetch usage unless a sign-in or damaged-row
recheck is due; one send reserves that appointment before reading usage.

An API key or a route without a pool login sends as it did without the pool;
`pace` and `status` identify it as `not-tracked-no-pool-login`. If an observed
OAuth login disappears and that account has a recorded sign-in hold, the
hold still applies until the pool sees a sign-in or another credential is
selected. After restart, a signed-out route with no selected credential may
send with configured authentication, but carries no token from the previous
pool login. A tracked active login with unreadable hold authority is not sent.
Provider aliases use the same hooks. Only the `anthropic` provider key takes
the existing signed placement path; another `providers` key cannot switch
the credential chosen by OpenCode. The token is never stored or shown by the pool.

For OpenAI, a host with typed Step deferral retries the original Step at its hold's
retry time. Older hosts stop it before sending and show when to retry.
On the older WebSocket host alone, a hold first committed after the
`model.request` check and before `experimental.ws.send` can be wrapped as a
generic stream failure by the host. Those are the boundaries of that case,
not a fixed elapsed-time bound; even then no held frame is written.
`heldSend({ sessionID })` reports the last refusal and its `retryAt` as `held`
before that time and `ended` at or after it. It is kept across restarts until
the next admitted primary send, session deletion, or the scheduled pool scan
after it has been ended for 24 hours. A caller never needs to parse an error
message.

A tracked OpenAI login without a usage reading waits up to 3 seconds for a
shared first read. On failure or timeout the send goes out unmeasured; `status`
includes `usageReadFailure.failedAt` and `nextTryAt`, 60 seconds later. Sends
in that interval do not wait. An outstanding read can still publish its
result within its 10-second bound. A measured login and an untracked route
do not add a usage read on the send path.

A new subagent on a Codex provider
takes that pace when the orchestrate mod's `codex.pool` is set (daily sets
`codex: { pool: true }`). When the pool has no reading (`measured: false`),
or without `codex.pool`, it asks the orchestrate skill's
`budget.ts --codex --admit --model <id> --role <role>` as before.
That script reads only this host's `~/.codex` transcripts. A hold latches
the call the same way. The orchestrate mod's `codex` option
names the providers, the script and `pool`; `false` turns it off.

### The fleet

A reading lags the agents just admitted, on every host spending the same
accounts. The pool's `fleet` option closes that gap. Each host records the
subagents orchestrate admits (`started`). It reads its peers' reports every
`pollSeconds` (30), and its pace charges each start in the fleet
`startCost` (0.005 of one account's week) for `settleMinutes` (10). The
hold names the extra: `the pool's weekly pace is over: its 2 accounts' weeks
are at 45.0% used of 100% on average, plus 15.0% of the week counted for 3
agents started in the last 10 min; the spend-evenly line averages 54.5% used
of 100% now, and the start holds past it`. It opens when the
oldest start settles. A report also carries the host's readings. A peer's
newer reading of a login this pool lists (the same credential id, such as
`store:<label>`) replaces the older one.

The transport is SSH over the tailnet. No port opens, and no token or
password crosses. A host reads a peer by running
`ssh -o BatchMode=yes <dest> 'bun run -'` with
`mods/pool/ssh/report.ts` on stdin. On the peer, report.ts asks its own
server on loopback (`~/.local/state/opencode/service.json`) for the pool's
`report` and prints it. The server can answer `rpc.unavailable` while it
replaces the plugin's registration. report.ts then asks once more a second
later. Any refusal that remains names the server's RPC error, such as
`the pool's report answered 400 (rpc.unavailable: …)`. daily configures the
peers (`scripts/daily.ts` `FLEET`): the Mac reads `bite-workbox` and `bite-hel`, and
each workbox reads `cvr@cristians-macbook-pro`. The Hetzner workbox
(`bite-cristian-hel`) is a member (mail on its tailnet address, the digest beside
the others) paired with the Mac over SSH both ways; the two workboxes are not
peers. Peering is symmetric: a member reads exactly the members that read it,
since an unread peer withholds every lease grant and would cost the reader its
resets. A member with no peer to ask for a lease claims no reset on its own
(`resets.auto` false); every member today has one. A host name not in `FLEET` gets no peer, mail that listens nowhere and the
bare digest; an empty or unreadable one goes by `unknown-host`, which the
pool accepts as its fleet host.

A worker launched on a provider this host does not pace is still reported as
a start. It is typed `unpaced` and carries no price. A peer that paces that
provider on the same accounts (`paced`) counts it once, at its own launch
estimate (`mods/pool/launch-admission.md`).

OpenCode runs the plugin once per directory it serves. The fleet is kept in
the plugin's storage, which belongs to the host, so every instance counts
the same starts, and a peer is read by one instance per half `pollSeconds`.
A peer that cannot be read is logged once, and the pace goes on without its
new starts. The /pool pane's Fleet line names it: `workbox down`.

Gaps: a reading merges only for credential ids both hosts list. An
OpenCode-signed login has a different connection id on each host. A ChatGPT
header reading is credited to the provider's active connection.

`bun run agents` copies role prompts from the orchestrate skill and reads
the Claude-family effort from its role table: implementor
`medium`, verifier `medium`. The orchestrate mod runs each role at that
effort on whichever model it gets. No generated prompt is edited by hand.

## Checks

```sh
export OPENCODE_DEV=~/Developer/personal/.rifts/opencode/prime-look
bun run gate              # lint, debt and typecheck at once, then the tests outside tests/, then the repo laws
bun run accept:land       # the due land files, within 60 s; the rest owed by name (accept:affected is the same)
bun run accept:owed       # every due file, deep ones too, no deadline
bun run accept            # all of them, the ledger ignored
```

`bun run gate` (`scripts/gate.ts`) links the fork, then runs oxlint, the
Effect debt ratchet and `bun check` over the root and every project at once,
then every `*.test.ts` outside `tests/` with `bun test --parallel=4`, then the
repo laws (`bun scripts/gate.ts --laws`): the tests about the repository or
about other tests, listed in `bunfig.toml`'s `pathIgnorePatterns`, so a plain
`bun test` never runs them.

A land's merge check, `bun scripts/gate.ts --merge <base>`
(`scripts/merge-check.ts`), checks what changed: oxlint and the debt ratchet
over the changed files, the typecheck of the changed packages and of those
that depend on them, and only the tests the change affects:
`bun test --changed=<base>` (the tests whose imports reach a changed file),
then the tests that cannot be seen by import: every test of a package whose
`package.json` names a changed package (one step: the graph's cycles make its
closure nearly every package); every `// @reads all` test of a changed package
(outside the workspace packages a test root's folder, `scripts/` or
`testbeds/`, is a package of its own); every test whose narrow
`// @reads <glob>` matches a changed path. A root file (`bun.lock`, the root
`package.json`, `effect-debt.json`), a document, `tests/` and `scenarios/`
change no package, so they run no test; `effect-debt.json` runs the debt
ratchet, and a changed `tests/*.test.ts` is named as owed to `bun run accept`.
The debt ratchet scans only the files it holds. The laws never run there. After
the land the post-land step runs `bun scripts/gate.ts --deep`, every test
outside `tests/` and then every law, and a red is reported, never a block.

The acceptance tests in `tests/` run real OpenCode, so they are not in the
gate. Each file runs as its own `bun test`, in a process group of its own, and
a host-level ledger of passes (`ACCEPT_LEDGER`, default
`~/.cache/opencode-accept/passed.json`, `scripts/accept-ledger.ts`) records
each pass under a key over what the file loads (`acceptKey` in
`scripts/reach.ts`): its reach less the packages' own unit tests, benches and
Markdown, and the acceptance shared inputs (root manifest, lock file, bunfig,
tsconfig, `scripts/reach.ts`, `scripts/link-fork.ts`, the runner's scripts,
Bun's version, the fork's path, commit, diff and lock file, the ledger's
version), not the lint policy or the gate. A file is **due** when the ledger
holds no pass with its current key younger than 24 h, so a fork change makes
every file due, and a pass expires after a day (the daily run). A pass needs
exit 0, tests that ran with none failed, no leaked server and no bun test
flags. A skipped test means no pass unless the file declares it with
`// accept: may skip <n> (<why>)` and `OPENCODE_DEV` is set: then up to `<n>`
tests may skip, as long as one ran (`tests/idle-compact.test.ts` runs one of
two cases by the fork's version). An undeclared skip, or any skip without
`OPENCODE_DEV`, is owed.

A file's tier is in its own text. A file marked `// accept: one at a time
(<why>)` (it asserts an upper bound on a time, rate or CPU: a duration, that
something happened by a time, frames a second, a share of a core, which load
breaks) or `// accept: deep (<measured s> s alone on a quiet host: <why>)` (it
takes over 15 s alone) is **deep**; every other file is **land**.
`scripts/accept.test.ts` fails when a file whose text, or the scenario it
drives, asserts such a bound lacks the one-at-a-time marker
(`scripts/accept-plan.ts`), or a deep marker names no measured time.

- `bun run accept:land [base]` (`accept:affected`, which `rift.accept` runs,
  is the same) runs the due land files: first those whose own text or scenario
  names a package changed since `base` (default: the merge base with
  origin/main; `A..B` replays a range) or that reach a changed file outside the
  packages, then the others, each group cheapest first by the recorded times.
  It is as wide as the free cores, at least 4, and ends within 60 s of its
  start (`ACCEPT_BUDGET_MS`), the lock wait aside (printed): no file starts
  after second 45, the files still running at second 50 are stopped with every
  process they started (their group, then each descendant by pid), and the
  leak check has the rest. Every due file it did not run is owed, by name, and
  owed files do not fail it. A land file at or over its 20 s share on a quiet
  host (1-minute load under half the cores at the start and the end) fails the
  run; on a loaded host it is reported, not judged.
- `bun run accept:owed` (the deep run) runs every due file of both tiers with
  no deadline: first a pool as wide as the cores the host's 1-minute load
  leaves free (at least one; `--parallel=N` sets it to N), then, with
  `--settled`, the one-at-a-time files one by one; without it they stay owed,
  `waits for a settled host`. A file that fails, but not by a leak, runs once
  more, alone, at the end: failing twice is a failure, passing the second time
  a pass the run names (`accept: passed <file> on its second run at load
  <l>`). Each file's output goes to a log under `ACCEPT_LOGS` (default
  `~/.cache/opencode-accept/logs/<head, 12 hex>/<file>.log`, the newest 5
  heads kept), and `--json <file>` writes the outcome: head, host, load at the
  start and end, and per file its status, why, seconds, log and whether it
  passed on its second run. On a quiet host a file over its 60 s deep share
  fails the run, except the files `SLOW_DEEP` in `scripts/accept-ledger.ts`
  lists, each with the unit that removes it (a test fails a listed file that
  no longer exists: the list only shrinks).
- `bun run accept` runs every file the same way, the ledger ignored, passes
  still recorded.

Each ends with the owed files, one per line, and one closing line that
accounts for every acceptance file: `accept: land <p> passed, <f> failed, <o>
owed in <s> s (owed: <d> deep, <b> past the budget; run bun run accept:owed)`.
`--list` prints the due files (in a land run, which of them the recorded times
say fit) and the closing line without taking the lock; named files narrow a
run, and the others it would have run are owed. `bun run test` still runs
every file one after another.

One run at a time holds the machine's accept lock (`ACCEPT_LOCK`, default
`$TMPDIR/opencode-accept.flock`, a flock(2) lock the kernel lets go when its
holder dies; `<lock>.owner.json` names the holder's pid, checkout and mode).
A land run that finds a deep run holding it leaves a mark
(`<lock>.wanted/<pid>`); the deep run, which looks every 250 ms, stops its
running files with every process they started and lets the lock go within 5
s (`accept: yielded the lock to a land run`), the land run's wait counted on
its 60 s clock. The stopped files stay owed, `yielded to a land run`, never
passed or failed; once no live mark is left the deep run takes the lock back,
reads the ledger again and goes on. A land run behind another land run waits
off its clock. A mark whose pid is dead is ignored. `scripts/accept-yield.ts`
holds the rules; `notes/accept-lock.qnt` is their Quint model. A run from a
checkout older than this lock takes the old directory lock
(`$TMPDIR/opencode-accept.lock`) and does not exclude a new run: a land always
runs in the new `integrate` checkout, so only a hand run from an old workspace is
the gap.

A test starts what it runs (opencode-drive, an OpenCode server, a
`run --standalone`) through `tests/owned.ts`, which stops everything that
child started when it exits, or when the test process does after a failure or
a timeout. opencode-drive puts its server and TUIs in process groups of their
own and leaves them running when it is stopped, so `owned` follows the
child's descendants, not only its group. Each file's `bun test` in an accept
run is a process group of its own, followed the same way (`scripts/leaks.ts`):
an OpenCode server or drive run still alive 5 s after the file ends is a leak,
which it names, stops and fails the file on. It only ever names the run's own
descendants, never the owner's servers or TUIs.

`bun run lint` is oxlint, then the Effect debt ratchet. oxlint's errors are the
layout fence (`.oxlintrc.json`, one import override per context; see
`ARCHITECTURE.md`) and the rules of `oxlint-plugin-effect` the workspace
already keeps. The plugin is pinned in the `lint` workspace (`lint/package.json`),
never the root, and `scripts/effect-debt.ts --check` refuses a root
dependency on it. The root's `effect` is 4.1.0, pinned with
`@effect/platform-bun` for the plain-Bun commands, and overrides move
opencode-drive's exact 4.0.1 `effect` peer and `@effect/platform-node(-shared)`
to it, so drive, the OpenCode SDK (`@opencode/client`, `/protocol`,
`/schema`) and the tests share one `effect`. On 2026-11-12 (3d002b7f) a 4.1.0
root broke every real-OpenCode scenario in `HttpApiClient`: it overrode only
the platform packages, so the SDK kept its own nested `effect` 4.0.1, two
instances in one process. `scripts/effect-debt.test.ts` holds the invariant:
one `effect` entry in the lock, at the root's pin, and drive's platform
packages and the SDK's `effect` resolving to it; the drive-backed acceptance
files (each connects through the SDK's `HttpApiClient`) prove that instance on
real OpenCode. The overrides come out when opencode-drive publishes a peer that
admits the root's `effect`. The kept rules are the 20 recommended rules it had
no finding of, and `requireSuppressionReason` (a suppression names its rule
and gives a reason after ` -- `). Rules enabled since, each once its findings
were fixed: `noTestGlobals` (no test writes the process's env or globals),
and, each with a generated test over the real config, `noReduceAccumulatorCopy`, `preferEffectFn`, `preferPredicateIsTagged` and
`requireNamedEffectFn` (a reducer builds its own local list, a spanned
generator is a named `Effect.fn`, a check of several tags is
`Predicate.isTagged`, and every `Effect.fn` has a stable name;
`scripts/effect-small-rules.test.ts`).

The production domain, every `decider/*.ts` and `mods/<mod>/*.ts` but
`*.test.*`, `*.spec.*`, `*.bench.*` and `mods/<mod>/laws.ts`, keeps six more
as errors, by glob, so a new mod or file is held as the old ones are:
`noAsyncFunction` (no async function or await), `noNewPromise` (no Promise
construction or Promise statics), `noThrowStatement`, `noNodeBuiltinImport`,
`noModuleLevelMutableState` (no module-level `let` or `var`; a `const` may
still hold a mutable value) and `noTryCatch`. Nested folders (adapters, UI),
`cmd/`, `scripts/` and the test files keep the boundary and test policy;
`scripts/effect-domain-policy.test.ts` lints generated forms in generated
domain and outside paths with the real config. Seven domain files keep one
try statement each as legacy debt: the `noTryCatch` override's
`excludeFiles` names exactly the domain files `effect-debt.json` budgets for
it, so one more try there passes oxlint and fails the ratchet:

| File | Try statements |
| --- | --- |
| `decider/tool-input.ts` | 1 |
| `mods/anthropic-auth/json.ts` | 1 |
| `mods/anthropic-auth/tool-alias.ts` | 1 |
| `mods/guard/kill.ts` | 1 |
| `mods/kernel/tools.ts` | 1 |
| `mods/kernel/wire.ts` | 1 |
| `mods/wake/wake.ts` | 1 |

Two files keep one finding each a newer
commit brought, as an exact-file override in `.oxlintrc.json` and a budget:
`mods/orchestrate/machine.ts` (`maxHalsteadDifficulty`) and
`mods/pool/memory/fleet-claims.test.ts` (`noReflectApply`). Its warnings are
advice. `settings.effect.testFiles` names the test code beyond `*.test.*`
(`tests/`, `scenarios/`, `laws.ts`, benchmarks, fakes), for the rules that
treat tests apart.

Every other recommended rule but `noComments` is debt, held by
`scripts/effect-debt.ts` (`bun run debt`, also the gate's `debt` leg).
`noComments` is not counted: it is a style preference, not an error class, so
the ratchet drops it (`DROPPED` in `scripts/effect-debt.ts`), and `--check`
fails when the config, the policy or a budget names it again.
`.oxlintrc.effect-debt.json` runs the pinned preset less `noComments`, every
other setting unchanged, over every source file git tracks or would track, and
`effect-debt.json` is the reviewed policy: the plugin and oxlint versions, the
rules it counts, the ignores and test globs it was measured with,
the host exemptions, and a budget per exact file and rule (plus
`directive/suppression`, each file's count of lint suppressions, so a new one
cannot hide debt). `--check` fails unless every count equals its own budget: a
new file or rule has none, one file's fixes never pay for another's debt, and
a fix fails until its budget is lowered in the same change
(`bun scripts/effect-debt.ts --tighten` lowers budgets to the counts and never
raises one). It also fails, never passing on an empty scan, when oxlint exits
with an error, prints no report, cannot parse a file, loads a different number
of rules, skips a source file, reports an unknown rule, or when the versions,
preset, ignores or test globs drift between `package.json`, the installed
packages, both configs and the policy. Nested configs are ignored.
`bun run debt` prints the counts per rule and area, `--counts` per file as
JSON, and `--measure` the unmodified preset's counts (no test globs, no
exemptions). `--bootstrap` wrote the first policy and refuses once one exists.

Parallel units edit both files at once, so git merges them by key, never by
line: `.gitattributes` routes them to the merge driver `effect-debt`, which
`install.sh` registers in the checkout's git config (a workspace copied from it
inherits it) as `bun opencode/scripts/effect-debt.ts --merge %O %A %B %P`
(`scripts/effect-debt-merge.ts`). Names, exemptions (per file and rule) and
overrides (per first file, their files and rules as sets) keep each side's
additions and drop each side's removals; a budget takes the side that changed
it, and one both sides changed differently takes both changes,
`ours + theirs - base`, dropped at zero. A value both sides changed
differently in any other way (the provenance, an exemption's reason, a rule's
setting) is left to `git merge-file`, with conflict markers. `--check` holds
the merged budgets to their counts as ever.

A host exemption switches one rule off for one exact file, in both
`.oxlintrc.effect-debt.json`'s overrides and the policy's `exemptions` with
its reason, and only for a capability no installed Effect service offers:

| File | Rules | Why |
| --- | --- | --- |
| `scripts/effect-debt.ts` | `noGlobals`, `noNodeBuiltinImport` | the lint subprocess adapter: the root has no Effect platform layer, so it spawns git and oxlint with `Bun.spawn` and reads and writes files itself |
| `scripts/effect-debt.test.ts` | `noEffectRunInTests`, `noNodeBuiltinImport` | the Bun test bridge (no Effect test runner is installed) and a real-process harness building throwaway workspaces |
| `scripts/effect-small-rules.test.ts` | `noEffectRunInTests`, `noNodeBuiltinImport` | the Bun test bridge, and a real-process harness building throwaway lint workspaces for real oxlint runs |
| `scripts/effect-domain-policy.test.ts` | `noEffectRunInTests`, `noNodeBuiltinImport` | the Bun test bridge, and a real-process harness building throwaway lint workspaces from the real configs and legacy files for real oxlint runs |
| `scripts/effect-process-policy.test.ts` | `noEffectRunInTests`, `noNodeBuiltinImport` | the Bun test bridge, and a real-process harness building throwaway lint workspaces from the real config for real oxlint runs |
| `mods/wake/process/readiness.test.ts` | `noEffectRunInTests` | the Bun test bridge: the generated model suite of the test-only readiness wait runs its Effect once with `Effect.runPromise` |
| `mods/update/model.test.ts` | `noEffectRunInTests` | the Bun test bridge: the update model run on its fake git, build and exec seams under a `TestClock` |
| `mods/update/git/source.test.ts` | `noEffectRunInTests` | the Bun test bridge: the fetch and the host's commands, run on a scratch git checkout |
| `mods/update/process/mark.test.ts` | `noEffectRunInTests` | the Bun test bridge: the handoff's mark over a scratch file and real `ps` |
| `mods/update/process/pin.test.ts` | `noEffectRunInTests` | the Bun test bridge: a stage's build tree pinned in a scratch fork checkout with real git and bun, and a stand-in build |
| `mods/orchestrate/git/fleet-record.test.ts` | `noEffectRunInTests` | the Bun test bridge: a batch's verified target recorded over scratch git repositories |

No other rule can be exempted (`EXEMPTABLE` in the script): a test-global
write, a fixed wait, a module mock, a swallowed failure or a style rule is
fixed or stays budgeted. `git diff --check` checks patch whitespace. The typecheck links every
workspace package (`mods/*`, `cmd/*`, `decider`) to the fork's installed host
packages; run `bun run link-fork` before and after `bun install` (an install
drops the links), and install only when changing the lock file. Link-fork, and
with it the gate, typecheck, accept and daily, first checks that `OPENCODE_DEV`
is an OpenCode checkout on this machine whose `packages/tui/node_modules` all
resolve (`scripts/fork.ts`), and stops before touching anything when it is not:
a Mac path on the workbox would leave every TUI plugin without `solid-js`. It also refuses a fork
whose install is not its checkout's (an exact pin linked at another version: a checkout moved
without an install, which hung Code Mode on 2026-11-20); run `bun install --frozen-lockfile` there.
The fork's own moves (`syncFork`, the upstream merge's fast-forward) install a changed `bun.lock`
themselves. No running process uses
the links: each build runs from its own sealed tree, and daily links the checkout only for the upstream
merge's checks. The pool's
login store suites (`tests/pool-store*.test.ts`, `tests/pool-fleet.test.ts`) write their store
in its slot-file format into their scratch directory (`tests/store/store.ts`), so they need
no other checkout.

The deterministic acceptance seams are the session API (the guard, compaction
at the agents' window, the Sabbath, held starts and subagent pace), the pool RPC and quota
calculation, the generated agent config, `bun run daily`'s config merge, and
opencode-drive frames (`scenarios/pool.ts`). The pane scenario covers
populated, loading, empty and failed-refresh states, and closing it.

## Remaining Claude mod features

The status mod's burn forecast, approaching-limit warning, login toasts,
project labels, account rotation and adaptive compaction tuning are not
ported: OpenCode compacts every role and primary agent at one fixed 400k
window, read from no tuner. The Sabbath guard remains.
