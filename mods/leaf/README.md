# @dotfiles/opencode-leaf

Leaf reviews for OpenCode sessions: an agent asks the owner to review a plan or a diff in
Leaf, the tool answers at once with an acknowledgment, and the
owner's verdict arrives later in the asking session as one message. The plugin that serves it
is `cmd/leaf/server.ts`; the terminal launcher is `cmd/leaf/open.ts`.

## The model

One review per tool call (`review.ts`). A retried call replays its answer instead of opening a
second review: the call is known by its dedupe key (`lc_` and 20 hex digits of sha256(session,
message, call)) and its record `call:<key>`, which names the review it made. The review's own id is
minted for it (see Identities). A review is

- **Staging** from the call's first write until its files are staged: no receipt exists yet. A retry
  of the same call with the same bytes finishes it; one with other bytes is refused. A staging
  request that has not been accepted by its ten-minute deadline is refused. Both the reconciler
  and the tool enforce it; a later retry cannot accept it even if the reconciler never ran;
- **Refused** when the call ended in a refusal its record holds: a retry gets the same refusal;
- **Pending** once accepted until Leaf's result, an end with no result, or its seven-day
  launcher/result expiry. This is distinct from the unaccepted request's staging deadline;
- **Settled** once, with its outcome (a verdict with Leaf's text verbatim, closed, unavailable or
  expired) and the delivery id the letter carries;
- **Delivered** once the session's inbox admitted that letter under that id, or **Retired** when
  its session was deleted or archived (saying which): a verdict never goes to another session.
  The courier reads the archive before the admit; the fork's admit does not look at it
  (`packages/core/src/session/synthetic.ts`), so an archive between that read and the admit is
  the one window where a letter still reaches an archived session.

A revision (`revises`) continues a series: allowed only from the same session and kind, on the
series' newest review, after it ended; the next round for changed bytes, the same round for the
same bytes after an end without a verdict. Anything else is a `conflict`; a `revises` naming a
review that was handed out but is no longer kept is refused as forgotten.

## Identities

Nothing the plugin makes after another thing was forgotten is ever equal to it. Every identity,
where it comes from, and what each comparison of it checks:

| Identity | Minted from | Compared where | What a match means |
| --- | --- | --- | --- |
| review id `lr_<epoch, 32 hex><count, 8 hex>` | the copy's epoch and its next count, once per review | the call's record, `revises`, the store's `review:<id>`, the spool's `reviews/<id>/`, the launcher's argv, a letter's `reviewId` | that one review: no other review, before or after, ever has it |
| generation `g<epoch, 32 hex><count, 8 hex>` | the copy's epoch and its next count, once per review (a retry of a staging call stages it again with the same one) | the launch descriptor, the launcher's argv, the result's folder, `bound` at settle | that one staging; a window opened on it writes only under it |
| series id | the id of the series' first review | the series head `series:<id>` (closed by the prune of its newest review before its files go), the plan's `series/<id>/`, Leaf's data `leaf-data/<id>/`, a tombstone's series | that one series: a series started later (a forgotten call's new review among them) has its own first review's id |
| round | the series' previous round + 1 (or the same round again) | the receipt and the letter only | nothing is looked up by it |
| call key `lc_<20 hex>` | sha256 of the call's session, message and call ids | the call's record `call:<key>` only | the same tool call: on purpose, a retry has it again; it names the call's current review, its tombstone, or nothing once swept, and only ever moves by compare-and-set |
| result destination, claim, end | the review id and generation | the reconciler reads only the live generation's folder | that staging's |
| delivery message id `msg_<12 hex><14 base62>` | at settlement, `session.newDelivery`: host time/counter for order, fresh secure bytes for identity | the inbox's admit reconciles by id | the letter chosen by the winning settlement CAS; it goes again under exactly this id |

**Why no identity repeats.** An identity is an epoch and a count in it. Each copy of the plugin
draws its epoch, 128 bits, from the host's secure random source (`SecureRandom`, WebCrypto's
`getRandomValues`) when it starts, and counts from 1 in memory, in one atomic reference; at the
(never reached) end of a count of 2^32 it draws a new epoch. Nothing is read back to mint: not a
counter in the store, not the spool's folders, not the clock. So:

- Two identities handed out by one copy differ: the same epoch, different counts (one atomic
  reference), or different epochs.
- Two identities handed out by different copies (another location's copy, a copy after a restart)
  have different epochs unless one host drew the same 128 bits twice; for k epochs ever drawn on a
  host that chance is below k²/2^129 (a million restarts: below 2^-89).
- None of the triggers that broke a counter enters this argument: the store's records lost, the
  store rebuilt empty or restored to an earlier copy of itself, the clock set back or forwards,
  all with or without a restart. `cmd/leaf/races.test.ts` "no two things share an identity" runs
  each loss × clock step × restart, and the mutant that keeps one epoch and counts on from what the
  store noted (0 when lost) fails it.

Delivery ids follow OpenCode's separate `msg_` contract: the prefix encodes `wallMs * 4096 +
counter` in the low 48 bits, and each trailing character maps one fresh secure byte to the
host's base62 alphabet. A clock step, a second copy, counter overflow or a restart can repeat
the prefix. Even for equal prefixes, a pair's chance of sharing a suffix is below 2^-83 (the
byte-to-character mapping is not exactly uniform). The id is persisted with the outcome before
admission, not re-minted on a retry. `races.test.ts` exercises two copies, restart, a clock rewind
and a lost admission reply against a deduplicating inbox.

The store keeps, per epoch, the highest count handed out (`mint:<epoch>`, written before the id is
given to anyone). It is knowledge, not a source: it tells a `revises` of a forgotten id
(`forgotten`, the id's epoch noted at or above its count) from one never handed out (`unknown`).
When the store lost it, an old id reads `unknown`; it still names nothing, and no later review has
it. One such record per copy started is kept (about 80 bytes each).

**"Is this thing alive" is asked of the thing.** A tombstone's series lives when its head is kept
and names a kept review of that series (`seriesLives`). A `revises` reads the review it names.
Since no id is ever minted twice, the record found under an id is that thing, never a later one
that took its name.

`leaf_review.qnt` is the lifecycle model, each kind of evidence apart (Leaf's result, the
launcher's end, the expiry, the session live, archived or deleted), with staging and refusal,
restart and a full disk:

    quint run mods/leaf/leaf_review.qnt --backend=typescript --max-samples=3000 --max-steps=30 --invariant=safe
    quint test mods/leaf/leaf_review.qnt

Each `run …Test` is the model's side of a runtime test that shows the same history:

| Model run | Runtime test |
| --- | --- |
| `endWithoutResultTest`, `closeIsClosedTest` | `cmd/leaf/review.sim.test.ts` "a close, Leaf ending with no result, and an invalid result each say no verdict" |
| `fullDiskThenRetryTest` | `cmd/leaf/replay.sim.test.ts` "a call retried after a failure at each submission boundary" |
| `archivedBeforeAdmitTest`, `deletedRetiresTest` | `cmd/leaf/review.sim.test.ts` "an archived session: …" |
| `archivedInWindowTest` | none on the runtime: the fork's window, reported to the fork |

It does not prove file system, process or time events; the sim tests (`cmd/leaf/*.sim.test.ts`)
and the real-file tests do.

## Persistence

- **Records** in the plugin's storage (`opencode/store.ts`): `review:<id>`, `series:<id>`,
  `call:<key>` and `mint:<epoch>`, each `{ rev, value }` written by compare-and-set. A new review's
  record (staging) is written first, then the call's record is moved to name it, then its files are
  staged, so no staged review is ever without its owner. A crash after the review's record leaves a
  staging review no call names: it is never receipted and the reconciler refuses it after ten
  minutes; a retry makes another review. A crash after the call's record leaves a staging review
  that a retry finishes before ten minutes, or refuses on/after that deadline. Two attempts of one call at
  once: the one whose call-record write lands first is the call's review; the other removes its
  own unstaged record and answers as the first.
- **The spool**, private to the user (`filestore/spool.ts`), at `$XDG_STATE_HOME/opencode/leaf-review`
  (else `~/.local/state/opencode/leaf-review`): keyed by the host user's state folder, never by a
  server's location, port or project, so any server of this user finds it and a server for another
  `HOME` never does. It holds the bytes reviewed, the launch descriptor, and in each generation's own folder the
  launcher's claim and end and the result Leaf writes (`.partial`, then renamed). Directories are 0700, files 0600. The
  root is opened once: the state folder's real path (links above the root are followed there
  only), then the root, a real directory of this user's, kept by path, device and inode. Every
  access after finds it the same directory, then reaches its file one name at a time through real
  directories: a swapped root, or a link or a non-directory anywhere below it, refuses the read,
  write or claim. A file is read from a handle opened without following a link, which must be a
  regular file with no other name (a hard link is refused) and no larger than its bound (a result
  256 KiB). A read checks the folder chain again before returning bytes. The root is opened as
  `<root>/.` so the kernel must traverse a directory; the final `lstat` of `<root>` still must
  match the held directory, not a link. Files are opened read/write without truncating or writing,
  so an accidentally concurrent FIFO replacement cannot block the open on Linux or Darwin; its
  held type fails validation. Directories are still checked by path: a same-user process swapping a
  folder for a link between the check and the open is outside the spec's threat model ("not an
  authorization system defending against a malicious process running as the same OS user").
- **Delivery** through the session inbox (`opencode/courier.ts`) with a minted id per settle, so an
  outage between admit and the record's update delivers once.

Retention: an ended review (delivered, retired or refused) that is no longer its series' newest is
pruned a week after its end, files first and record last; the newest of a series stays revisable
for thirty days, then goes with the series' plan and Leaf's data, its head left closed for good.
Nothing still owed (staging, pending, settled) is pruned. A folder directly under the spool's `reviews/`, `series/` or
`leaf-data/`, named by a review id, that no record names (a review's with no `review:<id>`; a series' with no head, or a
closed head whose newest review is gone) is removed by the next pass once `ORPHAN_GRACE_MS` (ten minutes, the staging
deadline) passed since it last changed, and logged once as a warning; the plugin makes these folders only after the
record and the head (`finish`), and the launcher and Leaf never make one, so a younger folder may still be a request in
flight. Nothing else under the state folder is touched.

### What wakes the reconciler

One pass takes the earliest deadline from the durable rows, not their files. The local worker is
notified at the initial review write, even on interruption or a storage error, and at request exit
and spool events. The first pass after activation scans the store. Between events it waits until
the earliest obligation or active retry. An elapsed timer rechecks wall time so a backward step
does not expire work early. Storage has no cross-process watch, and a wall-clock step does not
reschedule an elapsed timer, so even an idle worker probes at most an hour later. With no due
work and unchanged review keys the probe reads no review bodies or call tombstones.

| Durable obligation | Where it exists / what makes it due | If an operation did not finish |
| --- | --- | --- |
| Unaccepted request (`Staging`), orphan included | `review:<id>.requestedAt` + 10 minutes, from the first durable write, even before `call:`, `series:` or any file | refusal CAS or next retry; the tool checks age before preparing a retry, before staging, and in the acceptance decision |
| Accepted review awaiting result (`Pending`) | `review:<id>.expiresAt` (7 days); also check result/end on events and at the active interval | activation or next active check reads the result before expiry; no file is required to find the obligation |
| Inbox admission and acknowledgment (`Settled`) | outcome, immutable message id and `settledAt` on `review:<id>`; deliver immediately and retry on the active interval | replay the same letter/id even if admission succeeded and only the success reply or the marker was lost |
| Ended review (`Refused`, `Delivered`, `Retired`) | its durable end time + 7 days, or 30 days if its series head still names it | retry from the retained row even if the head was closed, spool removed or call entombed before the failure |
| Tombstone (`Pruned`) | `call:<key>.prunedAt` + 90 days, from the prune's call CAS | on a read/failure or lost CAS try again in an hour; a crash before review removal still leaves both obligations visible |
| Unreadable store/pass | durable keys have not been consumed; retry on the active interval if the review or scan failed, in an hour for a call read | a restart always rescans, so a deadline need not be written into the store that just failed |

`Made` and `Swept` call states, a closed series head and identity counters have no independent
time obligation. A launcher checks the seven-day deadline at use but does not maintain a timer.
The retained receipt remains a record of acceptance, even when its command has expired.

**What a retry of a call gets** (the tools' contract). A retry is the same call: its own session,
message and call ids. While its review's record is kept it replays the answer the call got. A
prune moves the call's record to its tombstone (which review, series and round it was), kept
`TOMBSTONE_MS` (90 days) after the prune. The spec's revision authority decides
the rest: "verify a `revises` belongs to this exact origin and kind and is latest terminal in its
series" (spec, Runtime and restart 1), and tombstones have "bounded retention" (spec, Runtime and
restart 3). So, by where the call's review is when the retry comes:

| The call's review was | Its record kept (until its own prune) | Pruned; its series still has a head | Pruned; its series forgotten too | Its tombstone forgotten too |
| --- | --- | --- | --- | --- |
| the earliest round | replays its answer | refused `conflict`: the series moved on; revise its newest review | a new review: round 1 of a series of its own | judged as a new call: round 1 of a series of its own |
| a middle round | replays its answer | refused `conflict`, as left | a new review: round 1 of a series of its own | judged as a new call: what it revises is forgotten, refused `conflict` |
| the newest round | replays its answer | none: its prune forgets its series | a new review: round 1 of a series of its own | judged as a new call: refused `conflict` when it revised, round 1 when it was the earliest |

Its own prune comes `RETAIN_MS` (7 days) after its end for a round that is not its series' newest,
`SERIES_RETAIN_MS` (30 days) after its end for the newest, with its series (`model.ts`); a review
still owed something is never pruned. A forgotten call's new review revises nothing: what it once
revised is gone, so it is not consulted, and the receipt says round 1, under a new review id and in
a new series of its own: the old id names nothing from then on (a `revises` of it is refused as
forgotten), and nothing old answers the new review, whose generation is new too, so a Leaf window
still open on the pruned review writes into a folder no read looks at. Every cell holds whatever the
order of the retries: `cmd/leaf/retry-orders.sim.test.ts` retries every round of series of one to
four rounds in every permutation, at every column.

The prune's steps, in order: for the newest review of a series, the series closed (its head moved
to `closed` by compare-and-set from the head the pass read: a revision that took the head first
wins, and the review is then an earlier round, pruned on that clock; a revision after it is refused
as forgotten; a series whose first request never finished, with no head, gets one made closed); the
files; the call's record to its tombstone (by compare-and-set,
only while it names this review); the review's record. A crash between any two leaves nothing a
later call inherits: before the tombstone the record is kept and a retry replays it; after it, a
retry makes a new review under a new id and moves the call's record to it, and the next pass
removes the old record and leaves the call's record alone (`cmd/leaf/retention.sim.test.ts`, the
crash case).

**The sweep checks the record itself, in the write that forgets it.** A tombstone past its 90 days
is moved to `Swept` (names nothing; the call is then unknown, and a retry re-points it like an
absent record) by compare-and-set from the revision the sweep read it at. The check (this record,
a tombstone, expired) and the forgetting are one conditional write, so a record a retry re-pointed
or revived after the sweep listed it fails the write and stays. The storage offers no conditional
remove (the fork's `ctx.storage`: `get`, `setIf`, `remove`, `scan`), and an unconditional remove of
a key a retry may write again is exactly the race, so a swept call keeps a `Swept` record (about 60
bytes) for good; a conditional remove in the fork would let the sweep drop it (a follow-up).
`cmd/leaf/races.test.ts` stops the sweep at each of its storage operations and runs a retry there,
stops the retry at each of its operations and runs the sweep there, and crashes either there before
a restart: the call never gets two reviews. For the prune of a series' newest review it races two and
three revisions of it, and a second copy's pass, in every order, the first two stopped at every pair
of their operations: at most one revision is ever acknowledged, it keeps its open series and its
files, and none is after the close.

**No version is reused: each compare-and-set, version and check across a delete and a re-create.**
A compare-and-set compares a record's `rev`, which counts from 1 when its key is made. A key removed
and made again restarts its count, and a writer that read the old record at rev n passes its compare
against the new one: a reused identity. The rule: **no key is ever made twice**, by construction.

| Kept thing | Its version or check | Made by | Removed | Across a delete then a re-create |
| --- | --- | --- | --- | --- |
| `review:<id>` | `rev`, compared by every move of the review (accept, refuse, settle, deliver) | the request that minted `<id>`, once (`setIf` absent) | by its prune, or by its own request when it lost the call's claim (named to no one) | cannot happen: only its minter makes it and no id is minted twice; a stale writer's `rev` n ≥ 1 never matches an absent key (read as 0) |
| `series:<id>` (the head) | `rev`, compared by a revision moving it and by the prune closing it; `closed` | the request that minted the series' first review (`setIf` absent), or that series' prune, made closed | **never**: a closed head is the series' tombstone, kept for good (about 80 bytes) | cannot happen. Round 6 removed it after the files; a revision then made it anew at rev 1 and another's stale rev 1 passed (verifier r6 M1). A revision whose prior has no head (its first request never finished) is refused as forgotten and makes none: only its minter or its prune makes a head, so an absent head is never a re-created one |
| `call:<key>` (the key repeats on purpose) | `rev`, compared by every attempt, the prune's tombstone and the sweep | the call's first attempt (`setIf` absent) | **never**: the sweep moves it to `Swept` | cannot happen; a retry claims a `Swept` record by its `rev` |
| `mint:<epoch>` | `rev` and `last`, compared by the CAS-max that notes a count | the copy that drew the epoch | never | cannot happen while the store keeps it; a store that lost it restarts its `rev`, and a stale note could then lower `last`, which only turns a refusal from `forgotten` into `unknown`: no identity is read from it |
| review id, generation | unique by epoch and count (above) | minted | never reused | a new thing gets a new one |
| inbox `msg_` id | winning settlement CAS's stored id, used for host dedupe | courier's host format and fresh secure suffix | review pruned; host owns inbox | time/counter can repeat; suffix is independent of both and stored with the first outcome |
| the spool's review, generation, series and Leaf-data folders (descriptor, result, claim, end) | named by those unique ids; the launcher's claim is an exclusive create | the staging of that id and generation | by the prune | a stale staging can make them again only for the same id and generation (the same thing, never another's) |
| the spool root's device and inode (`same`) | the root's name against the handle the anchor holds, around every access | the anchor, once | the user may remove the root | an inode number is reused once freed (at once on Linux's ext4), so the anchor keeps the root's open handle, never bare numbers, and compares against it: while held, no directory made later can have its number. Pinned |
| a file's device and inode at a read (`readBounded`) | the name against the opened file, looked at last, while the handle is open | Leaf, the launcher, the spool | a swap, a prune | the handle holds the file, so a match means this very file from the open to that look. Pinned |
| the first look at the root (`step`) and at a file (`readBounded`) | type only (a link, a FIFO, no folder), never compared | | | no identity: what is judged (type, mode, links, size) is read from the held handle |
| the call's `Swept`, the head's `closed` | states, not counters | the sweep, the prune | never | they are what keeps a key from being made twice |

`filestore/inodes.test.ts` proves the two pinned rows on a fake file system that hands a freed inode
number to the next file at once: the file, or the root, replaced before each operation of a read in
turn. A read returns bytes only from the file, and below the root, the name named at its last look;
with the handle closed before the compare (the unpinned mutants) both are red.

**A verdict is bound to what was reviewed.** Each review gets a generation, minted with it and
never reused; the record and the launch descriptor pair it with the digest of the staged bytes (and
the record with the session, series and round). Leaf is given a result path in
that generation's own folder, the launcher opens only the generation its command names (an old
receipt's command for a replaced staging does not open) and only bytes that still hash to the
digest, and the reconciler reads a result only from the live generation's folder and delivers it
only when the descriptor still names that generation and the staged bytes still hash to the
record's digest. Anything else is a stale verdict (`StaleVerdict`): never delivered as an answer.
A result in the live generation's folder for bytes that changed under it ends the review
unavailable, saying so, and stays on disk for diagnosis until the review's files are pruned; a
result any other window wrote is in a folder nothing reads, and goes with the review's files. When
Leaf ends on a generation that is no longer the review's, the launcher tells the person in that
terminal that their answer was not delivered.

Expiry compares the server's wall clock with the time recorded at the call: a host whose clock
jumps may expire a review early or late; the result read before expiry always wins.

## Layout

| File | What |
| --- | --- |
| `review.ts` | the review aggregate, its decider, the revision rule, the letter |
| `result.ts` | Leaf's result file, decoded strictly |
| `model.ts` | requests and the reconciler, on the services |
| `service.ts` | the services the model needs |
| `opencode/` | storage and inbox on the plugin context |
| `filestore/spool.ts` | the private spool on the host's FileSystem and Path |
| `process/source.ts` | plans and diffs read through git, with the owner's config off |
| `process/leaf.ts` | the Leaf binary (0.18 only), its argv and environment |
