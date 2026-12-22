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
kernel, status, the queue, git, idle compaction, auto-title,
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


[lines 368-394 of 778 cut (2 KB); full output saved to /Users/cvr/.local/share/opencode/shell/7a5e4f092cf8272d13a53262a5c76939be0bcfae/sh_289ce6e6b0012QuWOnJS25LFwX.out]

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
pool accepts as its fleet host. A host's entry can name further OS users
(`users`), each with a digest port, a mail port, a digest name and a pool host name of its
own, so their servers run beside the first user's; daily picks the entry of the user it
runs as.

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

`bun run agents` copies role prompts from the orchestrate skill's
`protocol.md`, writes `mods/orchestrate/orchestrator.md` as the
orchestrator's section, and reads the Claude-family effort from that file's
role table: `medium` for implementor, verifier and worker. The orchestrate
mod runs each role at that effort on whichever model it gets, unless the call
or the agent's config names a variant (`model#effort`), which wins. No generated prompt is edited by hand.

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
Before that it moves the fork checkout to `prime-look`'s commit, installs when
a package link is missing or stale and links the fork; when it cannot, it runs
nothing and says why.

The gate also runs in a Linux box (instabox), so several heads check at once
and none takes this machine's cores:

```sh
bun scripts/box-image.ts [<mods commit>] [--fork <commit>]   # save the image mods-main-<commit> (default origin/main)
bun scripts/check-in-box.ts <commit or branch> [--merge <base>] [--limit <minutes>] [--log <file>]
```

`scripts/box-image.ts` starts a fresh box and runs `scripts/box-image.sh` in
it: mods at the commit (whole history) and the fork at the head of its
`prime-look` on GitHub (or `--fork`), both public clones, so the box holds no
credential; bun at the fork's `packageManager` version; both installs; a git
identity, with the account's full name that git falls back on when a test
hides every config (the check gives each box's host name a domain for the
same reason, as a Mac's `.local` name serves); `lsof`; and a `mktemp` that takes macOS's `-t <prefix>` in GNU's
place, since many tests make their scratch folder that way and GNU's refuses
a prefix without X's. It saves the box as the snapshot
`mods-main-<commit, 10 hex>` (its description names the mods and fork commits
and bun's version), removes the box, and keeps the newest three images.

`scripts/check-in-box.ts` starts a box from the newest image whose commit is
in the head's history, brings the head (and the base, with `--merge`) in as a
git bundle of the commits the image lacks, so unpushed lane work checks too,
runs `scripts/check-in-box.sh` there (`bun install`, then the same
`bun scripts/gate.ts [--merge <base>]` with `OPENCODE_DEV` at the box's fork),
shows its output as it comes, and exits with the gate's code (124 past the
limit, default 30 minutes). The box is named `mods-check-…` and is always
removed: at the end, on the limit, on Ctrl-C or a kill, and by the server 15
minutes past the limit should the command die without its cleanup.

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
holds the rules; `mods/orchestrate/AcceptLock.tla` is their TLA+ model. A run from a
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
domain and outside paths with the real config. Six domain files keep one
try statement each as legacy debt: the `noTryCatch` override's
`excludeFiles` names exactly the domain files `effect-debt.json` budgets for
it, so one more try there passes oxlint and fails the ratchet:

| File | Try statements |
| --- | --- |
| `decider/tool-input.ts` | 1 |
| `mods/anthropic-auth/json.ts` | 1 |
| `mods/anthropic-auth/tool-alias.ts` | 1 |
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

The deterministic acceptance seams are the session API (compaction
at the agents' window, the Sabbath, held starts and subagent pace), the pool RPC and quota
calculation, the generated agent config, `bun run daily`'s config merge, and
opencode-drive frames (`scenarios/pool.ts`). The pane scenario covers
populated, loading, empty and failed-refresh states, and closing it.

## Remaining Claude mod features

The status mod's burn forecast, approaching-limit warning, login toasts,
project labels, account rotation and adaptive compaction tuning are not
ported: OpenCode compacts every primary agent at a fixed 400k window and
every role at a fixed 270k one (`scripts/compaction-window.ts` replays the
cost of others), read from no tuner. The Sabbath guard remains.