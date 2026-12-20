# box: a subagent in its own instabox box

The law for units 2 to 4 of the instabox mod. The model is `BoxPerSubagent.tla` (checked by everystate through
`bun scripts/spec.ts mods/box/BoxPerSubagent.tla`); the tests are owed laws: they run now, fail with
`not implemented: <Law>` because `service.ts`'s layer is a stub, and are green in the gate as expected failures
(bun's `test.failing`; when a law starts passing, remove `.failing`).

## The seam

`instabox.ts` is the only boundary into the provider: `create(spec)`, `exec(box, argv, stdin?)`, `stream(box, argv, io)`,
`resize(box, diskGb)`, `remove(box)`, `list()` — a box is named for its lineage (`boxNameOf`), so the reaper finds it by
listing boxes and matching names. `stream` feeds a command's stdin and stdout as streams, never one array or base64
string, for a carry too large to hold whole.
Secrets cross as names only: `SecretName` is a branded string with no public constructor, `secretName()` accepts
only `[A-Z][A-Z0-9_]*`, and `BoxSpec.secrets` is the only secret-bearing field — no field, map or argument takes
a value, so a value cannot be typed into the seam without a cast (and is refused at runtime).

`service.ts` is the supervisor contract the tests drive: `request(held?)`, `admit`, `reconcile` (create queued
boxes in order under the cap, retry removals, reap boxes whose session is gone), `tool`, `wait`, `wake`,
`handBack`, `cancel`, `sessionDeleted`, `restart`, `state`. `fake.ts` is the scripted instabox seam the tests use.

## States

Box: absent -> creating -> ready <-> inuse; ready/inuse -> paused (auto-pause while the subagent waits) -> ready;
create may fail (creating -> absent); the ssh certificate may expire and renew; a finished subagent's box enters
removing, where the branch is pushed, the request file written and checked, then remove succeeds or fails (visible,
retried) -> removed. Subagent: held by the pool -> queued -> running <-> waiting -> handback | cancelled | deleted.
The durable record is written before create; a server restart forgets everything else and boxes live on.

## Laws

| Law | TLA invariant | Test |
| --- | --- | --- |
| NoOrphanBox | `NoOrphanBox`, `OrphansRemoved` | `lifecycle.test.ts`: a box with no live subagent is removed, also after a restart between create and the record |
| NoBoxlessRun | `NoBoxlessRun` | `lifecycle.test.ts`, `tools.test.ts`: no tool on the home host; no ready box waits/fails with a named reason; a write lands in the box and a home path is refused |
| CapHolds | `CapHolds` | `lifecycle.test.ts`: at most N boxes exist or are creating and creates run concurrently up to N; over current tickets no start holds or is creating a box while an earlier ticket waits at the cap; a failed create takes a new ticket at the back before it waits again (`NoTwoCreatesInFlight` witness cfg) |
| HeldStartsHoldNoBox | `HeldStartsHoldNoBox` | `lifecycle.test.ts`: a subagent held by the pool has no box yet (the pool holds before admission; a paused box belongs to an admitted subagent waiting on a model) |
| OneBoxOneSubagent | `OneBoxOneSubagent` | `lifecycle.test.ts`: one box, one subagent; never shared or reused (a snapshot is the only share) |
| RemovedMeansRemoved | `RemovedMeansRemoved` | `lifecycle.test.ts`: the pushed branch and request file are checked before remove; a failed removal stays visible and is retried |
| SecretsByName | `—` | `tools.test.ts`: Secret names only, never a value |
| AnySnapshotTemplate | `—` | `tools.test.ts`: the orchestrator names any snapshot or template; nothing project-specific is built in |

Each invariant is shown red by a mutant configuration beside the model (`*.mutant.cfg`, `\* expect: <Law>`):
record after create and no reaper (NoOrphanBox), local fallback (NoBoxlessRun), no cap and jump queue (CapHolds),
held start takes a box (HeldStartsHoldNoBox), reuse box (OneBoxOneSubagent), remove unchecked (RemovedMeansRemoved).

## The kernel in the box (unit 2's open choice, decided)

The cell worker process itself runs in the box, its tool calls tunnelled home (see "The kernel" below): code in a cell
that touches files, processes or the environment acts in the box, never on the home host; a tool call with no ready box
waits or fails with a named reason; a home path is refused; the orchestrator names any snapshot or template and Secrets
cross as names only.

## Nesting

A starter is whatever runs the mod and the server: the root host (`ROOT_HOST`) or a box started with role
`orchestrator`, which runs its own server and is a starter too; a `worker` box starts nothing. A box's name is
`box-<hex(root)>.<hex(parent)>.<hex(session)>`; `formatBoxName`/`parseBoxName` round-trip (`name.test.ts`), so
`list()` alone rebuilds the tree. `secretsForRole` puts the create credential, Secret NAME `INSTABOX_API_KEY`
(`CREATE_CREDENTIAL`), on orchestrator boxes only, never workers. Several starters share one provider; `Tree`
(`treeLayer` stub) and `fake.ts`'s fake provider drive `tree.test.ts` (owed: `not implemented: <Law>`).

| Law | TLA invariant | Test |
| --- | --- | --- |
| OrgCapHolds | `OrgCapHolds` | `tree.test.ts`: at most N boxes in the whole tree, counted from the provider list, not one starter's memory |
| DepthHolds | `DepthHolds` | `tree.test.ts`: no box deeper than D |
| LineageNames | `LineageNames` | `tree.test.ts`, `name.test.ts`: every name determines root, parent and session; list() rebuilds the tree |
| SubtreeRemoved | `SubtreeRemoved` | `tree.test.ts`: a cancelled or lost starter's subtree is removed by the nearest live ancestor's reaper |
| LeafStartsNothing | `LeafStartsNothing` | `tree.test.ts`: a worker box has no create credential and starts nothing |
| NoDoubleReap | `NoDoubleReap` | `tree.test.ts`: two ancestors reaping one orphan remove it once and neither fails |
| HandBackClimbs | `HandBackClimbs` | `tree.test.ts`: a child's hand-back reaches its starter; a starter hands back only after its subtree |

Faults (Restart of any starter including the root host, Lose of an orchestrator box, CreateFail) are always
enabled in Next; `Mutant = "none"` is the design. Every mutant has a green twin `*.design.cfg` with the same
constants; the design is red-free at K=3, N=2, D=2 where both caps bind. `OrphansRemoved` and `LostSubtreeRemoved`
are properties in every design cfg under WF_vars(Reap(0,b)) and WF_vars(CreateOk(b)). Each `*.mutant.cfg`
breaks one named invariant with its trace.

## Pool endpoint

A box reaches models as an ordinary provider: `http://127.0.0.1:<boxPort>/v1` in the box, answered by its home's
pool (every account, paced, counted, held). Use it from a script that starts boxes, on any home host running the server:

    bun cmd/pool/box-endpoint.ts open <box> --session <home session id> [--providers opencode-go,anthropic]   # JSON: ports, token file, config, provider ids, run line
    OPENCODE_CONFIG=~/.config/opencode-box/opencode.json opencode run -m home/deepseek-v4.1-flash "..."   # in the box
    OPENCODE_CONFIG=~/.config/opencode-box/opencode.json opencode run -m home-anthropic/claude-opus-5-5 "..."
    bun cmd/pool/box-endpoint.ts close <box>        # and: list

A grant names its providers (default: opencode-go alone, as before). The box config holds one provider per granted
provider, each in its own wire format and keyed by the token file: the first is `home` at `/v1`, each other
`home-<provider>` at `/v1/<provider>` (`@ai-sdk/openai-compatible` for opencode-go, `@ai-sdk/anthropic` for anthropic;
the listener takes the token from Authorization or Anthropic's x-api-key). A request on a served provider's prefix the
grant does not name answers 403 naming it.

Endpoint (`mods/pool/box-endpoint.ts`, composed in `cmd/pool/box-endpoint/`): a loopback listener per grant; port AND
`bxt_` token checked; a request goes through `directPlace` (cmd/pool/server.ts), the function a local session's
request takes at its `http.request` hook (`pool.place`: account, pacing, holds, the account's run), and its answer
through `onResponse`, the local `http.response` hook's body. An Anthropic request is signed at home by the auth
plugin's own hooks on its live exchange (`pooledRequest`, `onResponse` in mods/anthropic-auth/fetch/exchange.ts: the
login's token and refresh, Claude Code's headers, betas, identity and tool aliases), on the login the pool's own
handoff decision places (`pool.place`, `pool.confirmed`), as a local request whose proposal was held. Only
opencode-go and anthropic are served; another provider is refused by name. Box side (`endpoint.ts`): the home makes an ed25519 key, installs it in the box (dropping any old endpoint
line), writes the token file and the provider config (mode 600), and holds `-R 127.0.0.1:<boxPort>:127.0.0.1:<homePort>`
on ssh to the box's own sshd through the gateway (`ssh -W`; the gateway refuses remote forwards). The ssh's remote
command reads the home's pipe, so the forward ends with the home process; close ends the ssh, removes the key in the box
and at home, and the token. Model `BoxEndpoint.tla`; laws `mods/pool/box/endpoint.test.ts`, `endpoint.test.ts`:
TokenBindsToBox, NoKeyInBox, PoolCountsBoxSpend (one counter; a hold answers 429 with Retry-After at its end),
RefusedWithoutToken, UnknownSessionRefused, StreamsPassThrough (abort cancels upstream), EndpointDiesWithHome.

Measured on one Linux box: stock `opencode run` answered "ok" through it with no key in the box; a request through the
forward took about 0.4 s more than a direct one (median 1.63 s against 1.26 s over 10 requests); the account's `live`
went 0 to 1 and its meters were read after the box's requests.

## The supervisor (unit 2: the box's life)

`supervisor.ts` implements `Boxes` over the instabox seam; `layer(instabox, { cap, record })`. Every law of
`lifecycle.test.ts` and `tools.test.ts` now runs as a normal test (`law` in `owed.ts`) over `fake.ts` and the seeded
interleavings of `scenario.ts`; the tree laws (`tree.test.ts`, `treeLayer`) stay owed.

- A start the pool holds is kept (with its config) but has no box and no box entry; `admit` gives it the next ticket.
- `reconcile` lists the provider, adopts each recorded box it shows (a recorded box it does not show goes to the back
  of the queue), retries every removal, then takes the front of the queue up to the cap (boxes existing, creating or
  removing all count), writes their entries as `creating` and only then creates them, concurrently. A failed create
  drops the entry and takes a new ticket at the back.
- Hand-back, cancel and session delete move a box to `removing` (written first) and remove it at once: push the
  branch to `refs/heads/<box name>`, write `.box/request.json`, check both (`git ls-remote`, `test -f`), `remove`,
  then `list()` must not show it; only then does the entry leave the record. Any failed step marks the entry
  `failed` (visible in the record) and the next `reconcile` retries it. A box is never handed to another session.
- `tool` runs a call in the session's own box over `exec`, or answers `waited`/`failed` with a named reason; a write
  to an absolute, `~` or `..` path is refused (`HomePathRefused`). Routing the real shell and file tools onto it, the
  subagent-start wiring and nesting are the next units.

### The record

`record.ts` is the durable record (held starts, the queue in ticket order, one entry per box: name, config, phase,
ending, failed), behind the `RecordStore` service; `restart()` and a new process rebuild from it and `list()` alone.
The house store for such a record is a mod's own owner-only JSON file under the XDG state folder, as mail keeps its
pairs (`mods/mail/filestore/pairs.ts`): `filestore/record.ts` keeps it at `$XDG_STATE_HOME/opencode-box/record.json`
(else `~/.local/state/opencode-box/record.json`), 0600 in a 0700 folder, written whole to a staged file renamed over
it. A missing file is an empty record; an unreadable one fails the home rather than forget a box. Without a store the
layer keeps the record in its process (what the law tests use); `filestore/record.test.ts` restarts the home process
over the file.

## Routing a boxed subagent's tools (cmd/box)

A subagent started with `box` keeps its loop at home; its host-touching tools run in its own box through
`Boxes.tool`. Without `box` nothing changes.

- **The start option.** cmd/box adds `box: { workspace, unit?, snapshot?, template?, vcpus?, memMib?, repo?, setup?,
  setupTimeoutSeconds?, diskGb?, secrets? }` to the host's subagent tool (as cmd/cache adds `cacheLifetime`). `workspace` is an absolute home
  checkout on a branch; `unit` a home directory whose files go in and come home; `repo` is a path in the box (relative to
  its home) of an existing clone of the repository from the snapshot or template, so the carry in sends only the
  commits the box lacks; `setup` is a shell command run once in the box workspace after the carry in and before the
  first tool call (output in `.box/setup.log`, a non-zero exit fails the start with its last lines as the reason);
  `setupTimeoutSeconds` is the setup command's time limit in seconds (default 300, at most 3600; a value outside
  1..3600 refuses the start with a named reason before any box is made, and a timeout names the limit that applied);
  `diskGb` is the root disk in GiB, applied with `instabox resize --disk` before the carry in; `secrets` are
  instabox Secret NAMES. Every new field is optional: without them a start behaves as before. The child's place is
  kept in its session metadata (`box`), and its session denies `DENIED` (route.ts). It keeps the kernel (IN_BOX).
- **Held starts.** The child is asked for as held from the progress that names it, and admitted only when the subagent
  tool answers that it runs: a start the host holds has no box (HeldStartsHoldNoBox).
- **The tools.** shell and job run under a POSIX runner in the box (runs.sh.ts, `.box/runs/<id>`: own process group,
  deadline, the home shell's limits); read, write, edit, glob and grep act on the box's files (files.ts; read returns exact
  bytes). Paths: absolute under the workspace or the unit, or relative to the workspace (place.ts); any other path is a home
  path, refused by name. A call while the box is not ready waits (each pause runs a reconcile) or fails with the box's
  named reason.
- **No home fallback.** An `execute.before` guard refuses a boxed child's call to any tool not routed (ROUTED) nor
  home-server-only (HOME_SERVER) nor run in the box by its own seam (IN_BOX: the kernel), and a routed tool whose execute
  is not cmd/box's (ROUTED_MARK). The same refusal (`boxedRefusal`) holds a call an external agent's cell makes past the
  host's hooks (mods/acp-agent/opencode/cells.ts).
- **The kernel.** A cell reaches node:fs, Bun.file, fetch and processes, so it cannot be routed call by call: its worker
  process runs in the box. The kernel asks the placer (`WORKER_PLACE`, mods/kernel/worker/place.ts, served here) where a
  session's worker runs; a boxed one is started over the box's exec channel (`Boxes.channel`, ssh stdio: no inbound
  port, no credential in the box), its frames unchanged. Each `tools.*` call comes home over that channel: routed tools
  act in the box, home-server-only ones run at home. At box start the box is probed once for bun and the worker's
  version (`.box/kernel/VERSION`, a hash of the bundle); a missing or different worker is carried in (mods/box/worker.ts:
  the bundled worker programs and their parser, at most 16 MiB). The probe is a call to the ready box, so the worker goes
  in after the carry and the setup (a setup may install bun); a start whose carry or setup failed gives the first cell
  that reason, by name. A box without bun fails the first cell by name. The channel is the box's one exec command (ssh
  on the real seam, the fixture's box command in the laws) handed to the kernel to run, as the carry streams it and a
  tool call runs it whole. The
  worker's kept bindings live in the box (`.box/kernel/kept`): the worker writes them itself and cannot reach a home
  path; they survive a home restart (the box is adopted) and go with the box at hand-back. If the placer cannot answer
  for a session marked boxed, the cell is refused (fail closed). Paths are one view: the box's real workspace path, read
  once in the box; routed tools accept and return it to a child whose kernel runs in the box.
- **An agy child with box** (mods/acp-agent). Its loop and sign-in stay home; its one tool is its cell, the kernel above.
  Its conversation is opened on the box workspace (the placer's `workspace` answer; a box that cannot say it never starts
  agy), and agy's own `fs/*` and `terminal/*` requests are refused by name. `bun cmd/box/prove-agy.ts --template
  universal` proves it on one real box with the fake agy.
- **Work in and out** (carry.ts). In: a home `git bundle` of the branch is streamed into the box and cloned to
  `workspace` with the home's git name; when `repo` names the box's existing clone of the repository, the box clone's
  refs are read and only `<have>..<branch>` is bundled and fetched into it, then the branch head is checked out in
  `workspace`. The unit is streamed as a tar to `.box/unit`; then `setup` runs once in the workspace. Nothing is held
  whole: bundle and tar bytes stream between the home process and the box (and back at hand-back), and a carry in
  larger than 256 MiB fails before the box's workspace is used with a named reason telling the caller to name a snapshot
  clone in `repo`. A failing carry or setup marks the start failed with its reason, which the child's tool call reads
  (never a bare "Unknown"). Out, before the box is removed: the box's new commits come home as a streamed bundle into
  `refs/box/<box>` and fast-forward the branch (checked out or not); the unit's files come home streamed and are checked
  by cksum. A hand-back whose work cannot fast-forward keeps the box, marked failed, and the next pass retries it.
  Uncommitted box changes do not come home.
- **Hand-back.** A boxed child that has had a step and goes idle with nothing running (its own background work or a box
  run) hands back; a deleted child's box is removed, an archived one's cancelled.
- **The real seam.** cli/instabox.ts: `instabox ls --json`, `create`, `rm`, and exec over ssh with `instabox ssh-config`
  (no output cap, bytes kept); a self-paused box is woken once. `bun cmd/box/prove.ts <existing box>` runs a shell, a write
  and a read in an existing box with create and remove refused.