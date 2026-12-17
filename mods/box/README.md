# box: a subagent in its own instabox box

The law for units 2 to 4 of the instabox mod. The model is `BoxPerSubagent.tla` (checked by everystate through
`bun scripts/spec.ts mods/box/BoxPerSubagent.tla`); the tests are owed laws: they run now, fail with
`not implemented: <Law>` because `service.ts`'s layer is a stub, and are green in the gate as expected failures
(bun's `test.failing`; when a law starts passing, remove `.failing`).

## The seam

`instabox.ts` is the only boundary into the provider: `create(spec)`, `exec(box, argv, stdin?)`, `remove(box)`,
`list()` — a box is named for its session (`boxNameOf`), so the reaper finds it by listing boxes and matching names.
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
| CapHolds | `CapHolds` | `lifecycle.test.ts`: at most N boxes exist or are creating; a start past the cap waits in order |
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
