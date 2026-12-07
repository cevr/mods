# log-view Specification

The session log is the sole source of truth for orchestrator state; a cross-session,
run-scoped kernel store is its rebuildable cache.

*(Note: `plan.md` §7 had not been written when this spec was authored, so items below
use brief part IDs `S1`–`S4`. This branch holds formal models and red-by-design tests
only—no product code or stubs—and is stacked on by implementor lanes rather than
landed directly to `main`.)*

## Invariants

| Part | Invariant (plain words) | Model / Test |
|---|---|---|
| **S1** | **No acknowledged write is lost** across interleaved concurrent writers, server crashes, and restarts. | `mods/kernel/SharedStore.tla` (`NoLostAck`), `mods/kernel/opencode/shared.test.ts` |
| **S1** | **Blind writes are impossible by construction**: the `SharedStore` API exposes only compare-and-set (`setIf(expectedRev)`), never an unguarded `set`, and rejects stale revisions without mutating state. | `mods/kernel/SharedStore.tla` (`NoBlindWrite`), `mods/kernel/opencode/shared.test.ts` |
| **S1** | **Model non-vacuity (negative check)**: replacing CAS with a blind write breaks `NoLostAck` and `NoBlindWrite`. | `mods/kernel/SharedStore.mutant.cfg` (`expect: NoLostAck, NoBlindWrite`) |
| **S1** | **Revisions are strictly increasing** on every accepted write and unchanged on rejected conflicts. | `mods/kernel/SharedStore.tla` (`StrictlyIncreasingRev`), `mods/kernel/opencode/shared.test.ts` |
| **S1** | **A reader never sees a torn value**, and committed values survive worker kills, new sessions, and server restarts. | `mods/kernel/SharedStore.tla` (`NoTornRead`), `mods/kernel/opencode/shared.test.ts` |
| **S1** | **Project and run scoping**: `list` and `remove` stay strictly inside `(projectId, run)`. | `mods/kernel/opencode/shared.test.ts` |
| **S2** | **Structured call record round-trips encode/decode** for generated values matching `CallRecord` (`id`, `who.{session,parent?}`, `what.{tool,action}`, full `input`, full `result`, `when`). | `mods/log-view/record.test.ts` |
| **S2** | **Records are never truncated**: generated 50,000-character inputs and results round-trip byte-for-byte. | `mods/log-view/record.test.ts` |
| **S2** | **Idempotent identity**: two records of the same call have equal `id` and equal encoded form; distinct calls differ. | `mods/log-view/record.test.ts` |
| **S3** | **Deterministic fold**: identical record histories produce byte-identical canonical state. | `mods/log-view/fold.test.ts` |
| **S3** | **Incremental fold (cursor law)**: `fold(all) = resume(fold(prefix), rest)` for every split `0 <= k <= N`. | `mods/log-view/fold.test.ts` |
| **S3** | **Cross-session commutativity**: records from different sessions touching disjoint units commute across interleavings. | `mods/log-view/fold.test.ts` |
| **S3** | **Rebuild after cache deletion**: deleting the cache and re-folding from the record list produces byte-identical state. | `mods/log-view/fold.test.ts` |
| **S3** | **Mixed-version tolerance**: unknown record kinds are preserved in `state.unknown` and ignored by known projections, never fatal. | `mods/log-view/fold.test.ts` |
| **S3** | **Status-table parity**: `statusTables(fold(history))` matches today's pure `RunTable` oracle (`mods/status/ledger/run-tables.ts` `tablesFromRows` + `mods/status/run-table.ts` `RunTable`; `mods/orchestrate` supplies `QueryAnswer` / move rules while effectful `fromCalls`, `layer`, and SQLite `record.ts` cannot run purely). | `mods/log-view/fold.test.ts` |
| **S4** | **Unresolved losses** (removed session, 30-day retention sweep, non-tool facts, another harness) remain explicit `test.todo` questions until decided by the plan. | `mods/log-view/decisions.test.ts` |

## Checking Notes

- **Formal models**: `scripts/spec.ts` checks TLA+ specs (`*.tla` + `*.cfg`) via `everystate` in the gate's 5 s budget; `mods/kernel/SharedStore.tla` and `mods/kernel/SharedStore.mutant.cfg` verify all S1 invariants and the blind-write negative check.
- **Typecheck with red-by-design imports**: `mods/kernel/opencode/shared.test.ts`, `mods/log-view/record.test.ts`, and `mods/log-view/fold.test.ts` intentionally import missing product modules (`./shared.ts`, `./record.ts`, `./fold.ts`), producing only TS2307 errors until implementor lanes add those modules (no exemptions added).

## LV-2

Row `LV-2` (plan §7.2, §7.4(iii) & (v), §7.6): additive dual-write of `LogRecord` v1 alongside all existing stores (existing stores remain the source of truth in this row).

- **Refused-call rule (T1)**: a refused tool call (`orchestrate`, `queue`, `ask_user_async`, `commitments`, `job`) leaves **no `LogRecord`** (`0` records emitted) and leaves folded state unchanged. (TUI `QUESTIONS.dismiss` RPC is an explicit user action, so per T3 it emits one `question.dismiss` record with `dismissed: false` when refused as owed under `decider/owed.ts`.)
- **Intra-session ordering & retry-idempotence fields (T6)**: every emitted `LogRecord` v1 carries `seq: number` (strictly increasing per-session sequence integer that orders records deterministically without wall-clock `at` ties) and `callID` / `id` (deterministic call/event token so a retried tool call with the same `callID` yields one record and folds once).
- **Fold entrypoint (`mods/log-view/fold.ts`)**: `export const foldLogRecords = (records: ReadonlyArray<Schema.Json>) => Lv2FoldState` (shape declared in `mods/log-view/lv2-laws.ts`).
- **Formal TLA+ model (`mods/log-view/DualWrite.tla`)**: checked exhaustively via `bun scripts/spec.ts` (`DualWrite.cfg` green across 256 states; negative check `DualWrite.mutant.cfg` breaks `RefusedLeavesNoRecord`, `SilentOwedDismiss`, `CallIdIdempotent`, and `StagedReceiptLaw` across 5,792 states).

| ID | Invariant (plain words) | Test |
|---|---|---|
| **T1** | **Step-by-step four-store equivalence**: over generated sequences of valid and refused calls (`orchestrate` lane/verify/verdict/land, `subagent` start & background result, `job.end`, `queue` set/upsert/remove/answer, `ask_user_async` ask/withdraw/answer/dismiss, `commitments`), `foldLogRecords` equals the live queue store, question sheet, commitments record, and status table after every step; refused tool calls emit 0 records. | `mods/log-view/DualWrite.tla` (`FoldMatchesStore`, `RefusedLeavesNoRecord`), `cmd/orchestrate/lv2-equivalence.sim.test.ts`, `cmd/queue/lv2-dual-write.sim.test.ts`, `cmd/wake/lv2-job-end.sim.test.ts` |
| **T2** | **Nothing reaches the model or agent recall**: HTTP provider request body bytes with dual-write ON are byte-for-byte identical to records-stripped, and `sessions_read({ full: true })` never contains a `LogRecord`. | `cmd/orchestrate/lv2-no-leak.sim.test.ts` |
| **T3** | **Silent TUI dismissal & owed rule**: `QUESTIONS.dismiss` writes one `question.dismiss` record on a `resume: false` synthetic message, wakes no idle session (0 assistant turns), and folds to closed-by-dismissal unless owed under `decider/owed.ts`. | `mods/log-view/DualWrite.tla` (`SilentOwedDismiss`), `cmd/questions/lv2-dismiss.sim.test.ts` |
| **T4** | **Bare-terminal staged receipt**: `scriptReceipts` with no server stages `<git-common-dir>/opencode-receipts/<head>-<tree>.json`; the next `verify` or `land` verifies `(head, tree)`, embeds one `gate.receipt` record, and deletes the file; two lands never embed twice; mismatched `head` or `tree` is refused and kept on disk. | `mods/log-view/DualWrite.tla` (`StagedReceiptLaw`), `mods/work/process/lv2-staged-receipt.test.ts`, `cmd/orchestrate/lv2-staged-receipt.test.ts` |
| **T5** | **Mixed-version rollback safety (`925b8220`)**: the installed `925b8220` writers/readers read and write all four stores after candidate dual-writes with nothing lost, and the candidate after it reads all stores intact and folds without error (offline installed writes are simply absent from the fold). | `mods/log-view/DualWrite.tla` (`FoldMatchesStore`), `cmd/orchestrate/lv2-mixed-versions.test.ts` |
| **T6** | **Call-id idempotence & wall-clock-free `seq` ordering**: a retried tool call (`same callID`) yields one record, and generated same-millisecond pairs/permutations within a session fold deterministically via `seq`. | `mods/log-view/DualWrite.tla` (`CallIdIdempotent`), `mods/log-view/lv2-order.test.ts`, `cmd/orchestrate/lv2-idempotence-order.sim.test.ts` |
| **Todo** | **Open plan questions**: plugin RPC questions (`askFor`/`withdrawFor`/`put`), ephemeral `wake`/`monitor`/`wake_cancel` timers, and post-land bare-terminal `accept`/`deep` receipts. | `cmd/questions/lv2-dismiss.sim.test.ts`, `cmd/wake/lv2-job-end.sim.test.ts`, `mods/work/process/lv2-staged-receipt.test.ts` |

## LV-2b

Row `LV-2b` (plan §7.2, §7.6; the follow-up to LV-2's verifier finding I1): **the log can rebuild every store, whole.** LV-2 held the fold of the records to a projection of each store (ids, text, state, ask). LV-2b holds it to the store's own read, every field, on the store production runs and on the memory store.

- **The property**: for every store (a session's queue; its question sheet, the rows other plugins put there by `askFor`, `withdrawFor` and `put` among them; the commitment record; the orchestrate unit rows; a job's end), after every step of a generated sequence of calls (valid and refused, every write path: tool calls, the owner's answers, dismissals, withdrawals, a staleness pass, a session's deletion), the fold of the records in the logs deep-equals what the store's own read returns. No projection: every field.
- **Fold entrypoint (expected, `mods/log-view/fold.ts`)**: `export const foldStores = (records: ReadonlyArray<Schema.Json>) => StoresFromLog`, the stores' own read shapes, declared in `mods/log-view/lv2b-laws.ts`: `queues[sessionID]` is `QueueStore.read` (`revision`, `items`, `touched`), `questions[sessionID]` is `QuestionStore.read` (`next`, `rows`, `kept`, `rev`), `commitments[repo]` is `CommitmentRecord.read`, `units[repo]` is `LedgerStore.units(repo)`, `jobs[jobID]` is the job's end. `foldLogRecords` stays the v1 projection, untouched. While `foldStores` is absent the laws read today's projection (`storesObserved`), so each reaches its field assertion and fails on the fields the records do not carry.
- **A record says the stored row, not the call's input**: the store keeps a row in its normal form (an ask only on an item that can wait on one; a question trimmed, its assumption on one line, its `askedAt`), and the record is built from that row.
- **The stores agree (state normalisations as laws)**: the memory `QueueStore` and the file `QueueStore` answer every write alike and read alike after it; the normal form is a law each owes, and a read written back changes nothing.
- **Records stay additive**: the v1 reader (the LV-2 fold at `a60a3276`, fetched by `git show` and run in its own process: `foldAtV1`) folds the widened records without error, to the old projection.
- **Records cost the model nothing**: the widened records add 0 bytes to the model's request.
- **Formal TLA+ model (`mods/log-view/Rebuild.tla`)**: a store's rows and rev, the fold of its records, a wipe and a rebuild from the records alone, and a writer's compare-and-set across it. `Rebuild.cfg` is green over 17,656 states (`FoldEqualsStore`, `FoldRevIsStoreRev`, `RebuildRestoresStore`, `NoLostUpdate`); `Rebuild.mutant.cfg` (a record built from the call's input) breaks `FoldEqualsStore`, `RebuildRestoresStore` and `NoLostUpdate` over 35,395 states; `Rebuild.rev.mutant.cfg` (a rebuild that restarts the rev) breaks `NoLostUpdate` over 22,299 states.

| ID | Invariant (plain words) | Model / Test |
|---|---|---|
| **T1** | **The queue, whole**: on the file store and the memory store, after every step the fold equals `QueueStore.read`: the revision and every field of every item (`owner`, `who`, `at`, `detail`, `session`, `unit`, `level`, `after`, `on`, `choices`, `doneAt`, `answered.at` beside LV-2's four); the touch times (`touched`) are their own test. | `Rebuild.tla` (`FoldEqualsStore`, `FoldRevIsStoreRev`), `cmd/queue/lv2b-full.test.ts` |
| **T2** | **The question sheet, whole**: on the OpenCode storage store and the memory store, after every step the fold equals `QuestionStore.read`: `next`, every field of every row (a plugin's `from`, a subagent's `to` and `letter`, `answered` among them), `kept`; the `rev` is its own test; and an `askFor`'s `question.ask` record says the stored row. | `Rebuild.tla` (`FoldEqualsStore`, `FoldRevIsStoreRev`), `cmd/questions/lv2b-full.test.ts` |
| **T3** | **The commitment record and the unit rows, whole**: on the SQLite record and the memory record, after every step the fold equals `CommitmentRecord.read` (equal today: a kept guard) and `LedgerStore.units(repo)`, every field of every row (`repo`, `run`, `id`, `status`, `phase`, `round`, `head`, `landed`, `lane`, `branch`, `updatedAt`). | `cmd/orchestrate/lv2b-full.test.ts` |
| **T3** | **A job's end**: the fold gives each finished job as the runner read its end (id, command, exit, status), whether it ended on an exit code (equal today: a kept guard) or by a signal (its timeout, the owner's kill). | `cmd/wake/lv2b-job-end.sim.test.ts` |
| **T4** | **Store-law parity**: the memory `QueueStore` and the file `QueueStore` keep the same normal form (an ask only in `needs-you` or `waiting`), a read written back changes nothing, and over generated writes and removes both answer and read alike. | `mods/queue/filestore/lv2b-parity.test.ts` |
| **T5** | **Rebuild**: a store wiped and written back from the records alone reads byte for byte as before the wipe; and after it, a compare-and-set made with a rev read before the wipe does not succeed against different content. | `Rebuild.tla` (`RebuildRestoresStore`, `NoLostUpdate`), `cmd/queue/lv2b-full.test.ts`, `cmd/questions/lv2b-full.test.ts` |
| **T6** | **Records stay additive**: the v1 reader folds the same records without error, as today's projection does (a kept guard, with a control: records of another version fold to nothing). | `cmd/queue/lv2b-full.test.ts`, `cmd/questions/lv2b-full.test.ts` |
| **T7** | **Size**: the model's request is the same bytes with the records written as with them stripped, and the records written are the widened ones. | `cmd/orchestrate/lv2b-size.sim.test.ts` |
| **Todo** | **Open plan questions**: must a rebuilt sheet read at the exact rev it had; where the record of an answer lives when the session refuses its delivery (the sheet holds the answer, no message carries a record); where the record of a forgotten sheet lives when its session is archived and its log stays; must the fold give the runner's whole `JobRecord`. | `cmd/questions/lv2b-full.test.ts`, `cmd/wake/lv2b-job-end.sim.test.ts` |

## LV-3

Row LV-3 (plan 7.3, 7.4 i and ii, 7.6): the cache is rebuilt from the session log through the installed full read path. A scanner reads each session's log from a stored cursor through the memory plugin's raw read, folds the records with foldStores and keeps the result in the shared store. Nothing reads the cache for behaviour in this row, with one exception the plan names: orchestrate's retention index names the roots that hold an open unit from it (7.4 ii).

The laws call the product by these names; each test declares the shape as a type and looks the export up by name, so until the export exists a law reaches its assertion and fails there:

- mods/log-view/cache.ts (it may re-export from a scanner module):
  - scanLog(store, reader) answers { ok, reason? }. reader is { sessionReadRaw, sessionSearchRaw }, each taking the fork's own input and answering the fork's own output. reason matches "cannot rebuild" when the read gives no metadata.
  - cachedStores(store) answers an Option of { cursors, stores }: each session's cursor (the id of its last turn read) and the StoresFromLog the cache holds, tombstones folded in.
  - archiveSession(store, sessionID) keeps the tombstone of a session about to be, or just, removed.
- cmd/memory/recall.ts: RAW = { id, methods: { sessionReadRaw, sessionSearchRaw }, events: {} }, registered by the memory plugin: the fork's two session tools it takes out of the catalog, answered uncut and unmasked for any session. It is an RPC between plugins, never a tool.
- The cache lives in the shared store under run logview (CACHE_RUN); a tombstone under run tombstone, key the session id (TOMBSTONE_RUN).

What starts a scan (a timer, an event, a read) is the implementor's. The plugin-seam laws give ten virtual minutes of quiet, ask orchestrate's retention index once, then look for the cache by its key (shared:<project>:logview:<key>) in whichever plugin's storage holds it.

The models: mods/log-view/Scan.tla (a scan with its cursor, cuts, two scanners and one wipe) and mods/memory/RetentionCache.tla (retention asking an index that reads the cache; it stands beside RetentionProtection.tla, which states the same protection through the ledger's step roots).

| ID | Invariant | Test |
|---|---|---|
| **T1** | **Rebuild**: after generated tool activity with compactions the cache is foldStores over every record of the log; with its keys wiped, the rebuilt cache is the same bytes (SHA-256) as before the wipe. The store's own write counter is left out of the bytes (LV-2b's open question). | Scan.tla (NoLostRecord, OnlyTheLog), mods/log-view/lv3-scan.test.ts, cmd/orchestrate/logview-sync.sim.test.ts |
| **T2** | **Incremental**: a scan from the stored cursors after N more records leaves the cache a full scan of the same log leaves. A scan cut at any of its writes, before or after the store takes it, then run again, neither loses nor doubles a record: the fold result is written before the cursor, and the fold is idempotent by a record's id and seq. | Scan.tla (NoLostRecord, NoDoubledRecord; mutants Scan.mutant.cfg, Scan.double.mutant.cfg), mods/log-view/lv3-scan.test.ts |
| **T3** | **A removed session's live unit is not lost**: a session holding a live unit, removed by its owner or swept by retention, leaves a tombstone, and the unit is in the cache after every scan, wipe and rebuild. A later record that closes the unit wins over the tombstone. A tombstone is one key for its session and at most 1 KiB. A tombstone is not deleted while a unit of it is live. | mods/log-view/lv3-tombstone.test.ts, cmd/orchestrate/logview-sync.sim.test.ts |
| **T4** | **Protected roots**: retention's pass keeps a root whose log holds an open unit and removes a root of the same age with none, when the ledger holds no step of that unit; also when the cache was lost before the pass, and for a unit opened after the last scan. The index advances the cache from the log before it answers. | mods/memory/RetentionCache.tla (LiveRootKept; mutant RetentionCache.mutant.cfg), cmd/memory/lv3-retention.sim.test.ts |
| **T5** | **Two scanners**: two scans of one cache, interleaved call by call in generated orders, lose no update, and the cache is the fold of the log: every write is a compare-and-set against what the scan read. | Scan.tla (NoLostUpdate; mutant Scan.blind.mutant.cfg), mods/log-view/lv3-scan.test.ts |
| **T6** | **Another session's log, and a fork without the read patch**: RAW reads a session other than any caller's, across its /compact, with every call's and message's metadata whole, and the scan through it leaves the fold of what the tools wrote. With no metadata on any call or message the scan answers "cannot rebuild" and leaves the cache as it was; with no cache it writes none, never an empty one. A log with calls and no record, on a fork with the patch, is a cache of empty stores, not a refusal. | mods/log-view/lv3-scan.test.ts, cmd/memory/lv3-raw-read.sim.test.ts |
| **T7** | **Cost**: a scan of a 50,000-turn log from a cursor at its end reads the new turns only (a count of reads and of turns read, stated per scan, never a time); a session with nothing new costs no turn. Every model request of a run with a scan after each turn is the request of the same run without scans, and the raw read is no tool the model is offered. | mods/log-view/lv3-scan.test.ts, cmd/memory/lv3-raw-read.sim.test.ts |
| **Todo** | **Open plan questions**: when a tombstone is deleted (the plan lets it stay for ever); what the summary tombstone of a swept root whose units are all closed holds; whether a tombstone also keeps open questions and commitments (the plan's folded delta) or live units only; whether a record written after the last scan and before its session is removed is lost; whether a root whose units are all closed is swept in this row. | mods/log-view/lv3-tombstone.test.ts, cmd/memory/lv3-retention.sim.test.ts |

Rulings of the orchestrator on this row: the tombstone laws state the safety half only, with the 1 KiB bound as a real test; no new RPC starts a scan for the tests (the index ask above); the names above are the row's.

## Checkpoint from the log

Unit checkpoint-from-log (spec r1): a compaction's checkpoint is a view over the session's log, not a summary a model wrote and not a read of the stores. The owner's words: the orchestrator's state as "materialized views over our logs ... the log being kind of the only source of truth"; a summary is "lossy ... oftentimes these things are false"; "replace the lossy summary and just see how it works".

The laws call the product by this name; the tests declare it as a type and look it up by name (mods/log-view/checkpoint-laws.ts), so until the export exists a law reaches its assertion and fails there:

- mods/log-view/fold.ts (it may re-export from a file of its own): checkpointOfLog(input) answers the checkpoint text. input is { session, turns, records, stored }. turns: the session's turns up to the cut as the host holds them (id, type, text), or why they did not read; only the newest compaction turn and what follows it are read. records: the LogRecord v1 entries of the session's log up to the cut, whole, each with its turn, or why they did not read. stored: the sections no fold exists for, each { name, how, rows } as its store answered (or why it did not). A pure function: no clock, no counter, no read of anything else.
- The orchestrate plugin's compaction hook (cmd/orchestrate/server.ts) gives that text as the summary with no model request when the checkpoint option names the agent derived, and when the option does not name the orchestrator at all.

The text's grammar, as the laws and the kept scenario read it (mods/log-view/checkpoint-grammar.ts holds the constants):

- Line 1 starts "Checkpoint of <session>", says "sessions_read() with no arguments" and that it "does not hold" the turns it replaced. Line 2 is "Checkpoint before this one: " and [<session>/<turn>] of the newest compaction turn, or none.
- Then the folded sections, in this order, each a heading and its lines: "## Owed: questions open to the owner", "## Queue: items not done", "## Units: open, or accepted and waiting on their land", "## Subagents running", "## Subagents handed back since the checkpoint before", "## Jobs ended since the checkpoint before".
- A row's line is "- <row> [<session>/<turn>] <its words>", the row one of question:<id>, queue:<id>, unit:<run>/<id>, subagent:<child session>, job:<job id>; the turn is one whose record names the row. A section with no row is "- none"; one that did not read is one line starting "- UNREAD" with why and the read to make.
- Then each stored section under "## <name> (read from its store, not the log)": "- <id> <words>" for each row, "- none", or the UNREAD line with the section's own read.
- Then "## His turns since the checkpoint before, verbatim": "- [<session>/<turn>] <his words, whole>", oldest first; then "## Never carried".
- Bounds, in characters: 12,000 for the text without its stored sections, 6,000 of them for his turns, 2,000 for each stored section.

| ID | Invariant | Test |
|---|---|---|
| **L1** | **View**: the same input gives the same text, byte for byte. The folded sections do not change with what the stores answered, at the plugins also with the questions and the queue stores failing or never answering. Turns before the checkpoint before are not on the path. A section with no fold stands under the store label. | mods/log-view/checkpoint-view.test.ts (L1 view), cmd/orchestrate/checkpoint-log.sim.test.ts |
| **L2** | **Nothing false**: every row line cites a turn of the log whose record names its row, and a section lists exactly the rows no later record ended (an answered, withdrawn or dismissed question, a done item, a landed unit, a subagent that handed back). Appending the ending record takes the line away and leaves every other. | checkpoint-view.test.ts (L2 nothing false), checkpoint-log.sim.test.ts |
| **L3** | **Nothing lost that is the owner's**: each of his turns since the checkpoint before is carried word for word, citing itself, and no turn from before it. Past 6,000 characters the oldest go first, whole, with one line that counts them, names sessions_read and cites the newest one dropped. Each checkpoint names the one before it, so every turn of his is carried or counted by exactly one checkpoint of the chain. | checkpoint-view.test.ts (L3), checkpoint-log.sim.test.ts, cmd/orchestrate/checkpoint.sim.test.ts |
| **L4** | **Cursor**: the opening lines above. | checkpoint-view.test.ts (L4 cursor), the sims |
| **L5** | **Never fails, no model request**: records that did not read leave every folded section UNREAD, never none, with his turns still carried from the turns; with neither read, his turns stand UNREAD too; a store that did not read leaves its own section UNREAD. At the plugins the hook answers within its budget (cmd/orchestrate/checkpoint-rows.ts BUDGET_MS) with the raw read never answering, and no compaction request is made. | checkpoint-view.test.ts (L5), checkpoint-log.sim.test.ts, checkpoint.sim.test.ts |
| **L6** | **Size**: the bounds above hold for long rows and long turns with every open row's id and citation kept (the words are what is cut); two cuts with nothing between them list the same open rows, nothing that ended and no turn of his, and a third is the second after its two opening lines. | checkpoint-view.test.ts (L6 size) |
| **L7** | **Switch**: with the option absent the orchestrator compacts derived and every other agent with the model's summary; the option naming summary for the orchestrator gives the model's summary; derived, then summary, then derived again: the third names the summary's turn before it, still lists what was open before the first and carries only his turn since the second, with one model request in all. | checkpoint-log.sim.test.ts, cmd/orchestrate/checkpoint-switch.sim.test.ts |
| **Gaps** | **Sections with no fold**, read from their stores and labelled: the commitments (a commitment.events fold exists, per repository and across sessions: a todo question), the standing rules and rulings (ledger decisions), the unrouted hand-backs (their routing is not in the log). Not carried at all today, with no record kind: alarms, wakes, monitors, automation rows, and jobs still running (the log has job.end only). | checkpoint-view.test.ts (the labelled section; the todo questions) |
| **Todo** | **Open questions**, each a test.todo in checkpoint-view.test.ts: the owner's answers verbatim or by the cursor; hand-backs older than the checkpoint before; running jobs; one turn of his over the bound; open rows alone over the bound; the commitments moving to their fold; cite the newest or the opening record; a turn of his holding a heading-like line; alarms and wakes; whether the bounds are right. | checkpoint-view.test.ts (test.todo) |

No TLA+ model: the view is a pure function and the hook is one read then one answer, with no interleaving to check. The kept scenario scenarios/kept/checkpoint-log.ts runs the same on the built pair with the option absent (a question the owner answered and an alarm are not driven there).
