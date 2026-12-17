# box: a subagent in its own instabox box

The law for units 2 to 4 of the instabox mod. The model is `BoxPerSubagent.tla` (checked by everystate through
`bun scripts/spec.ts mods/box/BoxPerSubagent.tla`); the tests are owed laws: they run now, fail with
`not implemented: <Law>` because `service.ts`'s layer is a stub, and are green in the gate as expected failures
(bun's `test.failing`; when a law starts passing, remove `.failing`).

## The seam

`instabox.ts` is the only boundary into the provider: `create(spec)`, `exec(box, argv, stdin?)`, `remove(box)`,
`list()` — a box is named for its lineage (`boxNameOf`), so the reaper finds it by listing boxes and matching names.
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

## Open choice for unit 2

Tools redirected from a home cell, or the cell worker process itself in the box with tool calls tunnelled home.
Either must keep the law: code in a cell that touches files or processes acts in the box or is refused, never on
the home host; a tool call with no ready box waits or fails with a named reason; a home path is refused; the
orchestrator names any snapshot or template and Secrets cross as names only.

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

A box reaches models as an ordinary provider: base URL `http://127.0.0.1:<boxPort>/v1` in the box, answered by its
home's pool (every account, paced, counted). Contract: `mods/pool/box-endpoint.ts` (endpoint) and `endpoint.ts` (box
side); model `BoxEndpoint.tla` (8 configurations: the design and one mutant per guard); owed tests
`mods/pool/box-endpoint.test.ts`, `endpoint.test.ts`. Transport: instabox's ssh gateway refuses remote forwards, so
the home opens a direct-tcpip channel through the gateway to the box's own sshd, signs in with a key it minted for
that box, and holds `-R 127.0.0.1:<boxPort>:127.0.0.1:<homePort>` there; the home listener is loopback only, one
port per box. Credential: a `bxt_` token minted per box session, read by the box's provider config as
`{file:<tokenFile>}`; no Secret carries it and no account credential enters the box.

| Law | Promise |
| --- | --- |
| TokenBindsToBox | a token answers only on its own box's forward; never after the box is removed or home restarts |
| NoKeyInBox | the box holds a loopback URL, a token file and Secret NAMES only |
| PoolCountsBoxSpend | a box request takes the local sessions' pool path: one counter; a held pool answers 429 with the hold's end |
| RefusedWithoutToken | no token or a wrong one: 401, nothing forwarded |
| UnknownSessionRefused | a session this home did not start gets no grant; a port no grant owns answers 401 |
| StreamsPassThrough | chunks reach the box as they arrive; the box's abort cancels the upstream |
| EndpointDiesWithHome | a home restart drops forwards and tokens: connection refused, the runner retries; never another path |

Measured (prototype, one Linux box, 10 non-streamed DeepSeek flash requests each): through the forward, median
1.63 s (0.82 to 1.84); home direct, median 1.26 s (1.02 to 1.64): about 0.4 s added per request. A streamed answer's
24 chunks arrived over 0.76 s. Stock OpenCode in the box answered `opencode run` through it with no Go key set.
