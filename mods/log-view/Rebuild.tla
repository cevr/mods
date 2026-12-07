-------------------------------- MODULE Rebuild --------------------------------
(*
 * Formal specification of row LV-2b (mods/log-view/SPEC.md, section LV-2b): the log can
 * rebuild every store, whole. Checked exhaustively by everystate via scripts/spec.ts.
 *
 * A store (a session's queue, its question sheet, a commitment record, the unit rows, a
 * job's end) holds rows under a rev. Every write path, a tool call or the owner's own
 * (an answer, a dismissal, a withdrawal), is Write or Remove here; a refused call changes
 * nothing and writes no record. The store keeps a row in its normal form, which is not
 * always what the call gave (an ask is kept only on a row that can wait on one; a
 * question is trimmed), and each write appends one record to the log.
 *
 * 1. Full equivalence (T1-T3): after every step the fold of the records equals the
 *    store's own read: every row whole, and the rev.
 * 2. Rebuild (T5): the store wiped and written back from the fold of the records alone
 *    reads as it did before the wipe.
 * 3. No lost update across a rebuild (T5): a compare-and-set made with a rev read
 *    before the wipe does not succeed against different content. The rebuilt store's
 *    rev is any rev from the fold's on: whether it must be exactly the fold's is the
 *    open question SPEC.md names; the model allows both.
 *
 * The mutants: a record built from the call's input rather than the stored row
 * (RecordSaysStored = FALSE: what LV-2 wrote, the verifier's I1 and askFor), and a
 * rebuild that restarts the rev (RebuildKeepsRev = FALSE: what a store's replace does on
 * a wiped sheet today).
 *
 * @reads mods/log-view/lv2b-laws.ts
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Ids,
  MaxRev,
  RecordSaysStored,
  RebuildKeepsRev

VARIABLES
  store,
  rev,
  fold,
  foldRev,
  phase,
  before,
  heldRev,
  held,
  lost

vars == <<store, rev, fold, foldRev, phase, before, heldRev, held, lost>>

\* What a call may give for a row, and what a store may hold: "done+ask" is not a normal form.
Inputs == {"waiting", "waiting+ask", "done", "done+ask"}
Rows == Inputs \cup {"none"}
Normal(input) == IF input = "done+ask" THEN "done" ELSE input

Empty == [id \in Ids |-> "none"]
Phases == {"live", "wiped", "rebuilt", "after"}
NoRev == MaxRev + 1

TypeOK ==
  /\ store \in [Ids -> Rows]
  /\ rev \in 0..MaxRev
  /\ fold \in [Ids -> Rows]
  /\ foldRev \in 0..MaxRev
  /\ phase \in Phases
  /\ before \in [Ids -> Rows]
  /\ heldRev \in 0..NoRev
  /\ held \in [Ids -> Rows]
  /\ lost \in BOOLEAN

Init ==
  /\ store = Empty
  /\ rev = 0
  /\ fold = Empty
  /\ foldRev = 0
  /\ phase = "live"
  /\ before = Empty
  /\ heldRev = NoRev
  /\ held = Empty
  /\ lost = FALSE

Writable == phase \in {"live", "rebuilt", "after"}
Moved == IF phase = "live" THEN "live" ELSE "after"

\* A valid write of one row, by any path: the store keeps the row's normal form and the log gains one record.
Write(id, input) ==
  /\ Writable
  /\ rev < MaxRev
  /\ foldRev < MaxRev
  /\ store' = [store EXCEPT ![id] = Normal(input)]
  /\ rev' = rev + 1
  /\ fold' = [fold EXCEPT ![id] = IF RecordSaysStored THEN Normal(input) ELSE input]
  /\ foldRev' = foldRev + 1
  /\ phase' = Moved
  /\ UNCHANGED <<before, heldRev, held, lost>>

\* A row removed (withdrawn, dismissed, answered and dropped, its session deleted): one record says so.
Remove(id) ==
  /\ Writable
  /\ rev < MaxRev
  /\ foldRev < MaxRev
  /\ store[id] # "none"
  /\ store' = [store EXCEPT ![id] = "none"]
  /\ rev' = rev + 1
  /\ fold' = [fold EXCEPT ![id] = "none"]
  /\ foldRev' = foldRev + 1
  /\ phase' = Moved
  /\ UNCHANGED <<before, heldRev, held, lost>>

\* A refused call: the store, its rev and the log are as they were.
Refused ==
  /\ Writable
  /\ UNCHANGED vars

\* A writer reads the store and holds what it read, to write back under that rev.
Read ==
  /\ Writable
  /\ heldRev = NoRev
  /\ heldRev' = rev
  /\ held' = store
  /\ UNCHANGED <<store, rev, fold, foldRev, phase, before, lost>>

\* The writer's compare-and-set: it succeeds when the rev it read is the store's, and an update is lost when
\* the content under that rev is not the content it read.
CompareAndSet ==
  /\ Writable
  /\ heldRev = rev
  /\ lost' = (lost \/ held # store)
  /\ heldRev' = NoRev
  /\ UNCHANGED <<store, rev, fold, foldRev, phase, before, held>>

\* The store is lost: its rows and its rev are gone; the log stays.
Wipe ==
  /\ phase = "live"
  /\ before' = store
  /\ store' = Empty
  /\ rev' = 0
  /\ phase' = "wiped"
  /\ UNCHANGED <<fold, foldRev, heldRev, held, lost>>

\* The store written back from the records alone, under a rev no earlier than the fold's.
Rebuild ==
  /\ phase = "wiped"
  /\ store' = fold
  /\ rev' \in (IF RebuildKeepsRev THEN foldRev..MaxRev ELSE {IF foldRev = 0 THEN 0 ELSE 1})
  /\ phase' = "rebuilt"
  /\ UNCHANGED <<fold, foldRev, before, heldRev, held, lost>>

Next ==
  \/ \E id \in Ids, input \in Inputs : Write(id, input)
  \/ \E id \in Ids : Remove(id)
  \/ Refused
  \/ Read
  \/ CompareAndSet
  \/ Wipe
  \/ Rebuild

Spec == Init /\ [][Next]_vars

\* T1-T3: while the store is there, the fold of the records is the store's own read, every row whole.
FoldEqualsStore == phase # "wiped" => fold = store

\* T2 (rev), T1 (revision): until a rebuild, the fold gives the rev the store reads at.
FoldRevIsStoreRev == phase = "live" => foldRev = rev

\* T5: wiped and rebuilt from the records alone, the store reads as before the wipe.
RebuildRestoresStore == phase = "rebuilt" => store = before

\* T5 (no lost update): no compare-and-set succeeds against content its writer did not read.
NoLostUpdate == ~lost

=============================================================================
