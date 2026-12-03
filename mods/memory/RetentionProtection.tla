---------------------------- MODULE RetentionProtection ----------------------------
(*
 * Session retention's protection of orchestrate step trees, as fixed by retention-ledger: the memory plugin's pass
 * (mods/memory/opencode/retention.ts, the "orchestrate.index" source) asks the index's RPC (cmd/orchestrate/server.ts
 * INDEX), which reads the ledger's step roots LIVE as the pass asks (LedgerStore.stepRoots: every root whose child
 * names a unit). A root in that answer is kept ("step"); when the ledger cannot be read then, every tree is kept
 * ("ledger-unread"), whatever entry is stored. Commitments still come from the location's FRESH index entry, written
 * by the location's orchestrate copy (publishIndex): at its start, after each record change (indexChanged) and every
 * REWRITE_EVERY; it outlives the copy in plugin storage and stays fresh while its record file is unmarked.
 *
 * A step's row is written when its start's call returns: queued and appended to the ledger's journal first
 * (process/ledger-store.ts write → keepAll), so a ledger that is down, or a server killed right after, loses nothing;
 * the journal replays into the ledger when it reads again. Past the journal's cap the oldest kept writes are dropped
 * (capped), but never a step's start (ledger-store.ts stepStartOf): Drop takes only other writes. The step roots a pass
 * reads are the ledger's rows with the step starts still journaled (process/ledger-store.ts stepRoots), so a start is
 * protected from its journal line, landed or not.
 *
 * One location, its trees by root. Timing guards (START_QUIET_MS, the rewrite timer) are left out: the model asks
 * whether the order of steps alone can break the promise.
 *
 * Check: bun scripts/spec.ts mods/memory/RetentionProtection.tla
 *
 * @reads mods/memory/retention.ts mods/memory/opencode/retention.ts mods/memory/sweep.ts
 * @reads mods/orchestrate/retention-index.ts mods/orchestrate/process/ledger-store.ts cmd/orchestrate/server.ts
 *)
EXTENDS FiniteSets

CONSTANT Trees            \* the roots of the location's session trees

Kinds == {"step", "other"}

VARIABLES
  stepped,       \* roots that started an orchestrate step (their start's call returned)
  rows,          \* roots whose step row the ledger holds
  journal,       \* kept writes not yet in the ledger, as [root, kind]: on disk, replayed at every start
  ledgerOk,      \* the ledger can be read and written
  open,          \* the location's orchestrate copy runs (its server is up and the location open)
  entry,         \* the location's index entry in plugin storage
  marked,        \* the record changed after the entry was written: the entry is not fresh
  old,           \* trees whose newest activity is past the retention
  removed,       \* trees a pass removed
  blindRemoved   \* trees a pass removed while the ledger could not be read

vars == <<stepped, rows, journal, ledgerOk, open, entry, marked, old, removed, blindRemoved>>

NoEntry == [written |-> FALSE, blind |-> FALSE]

\* publishIndex: its commitments (none here) and whether the ledger read; the steps are not taken from it.
Written == [written |-> TRUE, blind |-> ~ledgerOk]

TypeOK ==
  /\ stepped \subseteq Trees /\ rows \subseteq Trees /\ journal \subseteq (Trees \X Kinds)
  /\ old \subseteq Trees /\ removed \subseteq Trees /\ blindRemoved \subseteq removed
  /\ ledgerOk \in BOOLEAN /\ open \in BOOLEAN /\ marked \in BOOLEAN
  /\ entry \in [written : BOOLEAN, blind : BOOLEAN]

Init ==
  /\ stepped = {} /\ rows = {} /\ journal = {} /\ ledgerOk = TRUE /\ open = TRUE
  /\ entry = NoEntry /\ marked = FALSE
  /\ old = {} /\ removed = {} /\ blindRemoved = {}

\* A root starts a unit's step, the ledger up or down: its row is journaled before the call returns, and lands at once
\* when the ledger takes writes.
StepStart(t) ==
  /\ open /\ t \notin removed
  /\ stepped' = stepped \cup {t}
  /\ rows' = IF ledgerOk THEN rows \cup {t} ELSE rows
  /\ journal' = IF ledgerOk THEN journal ELSE journal \cup {<<t, "step">>}
  /\ old' = old \ {t}
  /\ UNCHANGED <<ledgerOk, open, entry, marked, removed, blindRemoved>>

\* Any other kept write while the ledger is down (an event, a hand-back): journaled too.
OtherWrite(t) ==
  /\ open /\ ~ledgerOk
  /\ journal' = journal \cup {<<t, "other">>}
  /\ UNCHANGED <<stepped, rows, ledgerOk, open, entry, marked, old, removed, blindRemoved>>

\* Past the journal's cap the oldest kept writes are dropped; a step's start never is (process/ledger-store.ts capped).
Drop(w) ==
  /\ w \in journal /\ w[2] # "step"
  /\ journal' = journal \ {w}
  /\ UNCHANGED <<stepped, rows, ledgerOk, open, entry, marked, old, removed, blindRemoved>>

\* A commitment changes: the writer marks the record (RecordFile.touch); indexChanged's rewrite is IndexWrite.
RecordChange ==
  /\ open
  /\ marked' = TRUE
  /\ UNCHANGED <<stepped, rows, journal, ledgerOk, open, entry, old, removed, blindRemoved>>

\* publishIndex, at a start, after a record change or by its timer.
IndexWrite ==
  /\ open
  /\ entry' = Written
  /\ marked' = FALSE
  /\ UNCHANGED <<stepped, rows, journal, ledgerOk, open, old, removed, blindRemoved>>

\* The server stops (a SIGKILL included: the journal is on disk); it starts again with the location open, or not.
ServerRestart ==
  /\ open' \in BOOLEAN
  /\ UNCHANGED <<stepped, rows, journal, ledgerOk, entry, marked, old, removed, blindRemoved>>

LedgerFaultBegins ==
  /\ ledgerOk /\ ledgerOk' = FALSE
  /\ UNCHANGED <<stepped, rows, journal, open, entry, marked, old, removed, blindRemoved>>

LedgerFaultClears ==
  /\ ~ledgerOk /\ ledgerOk' = TRUE
  /\ UNCHANGED <<stepped, rows, journal, open, entry, marked, old, removed, blindRemoved>>

\* One journaled write lands once the ledger takes writes (in any order: the model does not rely on the oldest first).
Land(w) ==
  /\ ledgerOk /\ w \in journal
  /\ rows' = IF w[2] = "step" THEN rows \cup {w[1]} ELSE rows
  /\ journal' = journal \ {w}
  /\ UNCHANGED <<stepped, ledgerOk, open, entry, marked, old, removed, blindRemoved>>

\* A month passes with no activity in the tree. An open location's timer rewrote its entry meanwhile.
TreeAges(t) ==
  /\ t \notin old /\ t \notin removed
  /\ old' = old \cup {t}
  /\ entry' = IF open THEN Written ELSE entry
  /\ marked' = IF open THEN FALSE ELSE marked
  /\ UNCHANGED <<stepped, rows, journal, ledgerOk, open, removed, blindRemoved>>

\* One pass over a stale tree (retention.ts with the "orchestrate.index" source): kept when no fresh entry covers its
\* location (project-not-indexed), when the ledger cannot be read as the pass asks or the entry says it could not
\* (ledger-unread), or when the step roots read now (the ledger's rows and the journaled starts) name it (step).
Covered == entry.written /\ ~marked
RetentionPass(t) ==
  /\ t \in old \ removed
  /\ Covered /\ ~entry.blind /\ ledgerOk /\ t \notin rows /\ <<t, "step">> \notin journal
  /\ removed' = removed \cup {t}
  /\ blindRemoved' = IF ledgerOk THEN blindRemoved ELSE blindRemoved \cup {t}
  /\ UNCHANGED <<stepped, rows, journal, ledgerOk, open, entry, marked, old>>

Next ==
  \/ \E t \in Trees : StepStart(t) \/ OtherWrite(t) \/ TreeAges(t) \/ RetentionPass(t)
  \/ \E w \in journal : Drop(w) \/ Land(w)
  \/ RecordChange \/ IndexWrite \/ ServerRestart \/ LedgerFaultBegins \/ LedgerFaultClears

Spec == Init /\ [][Next]_vars

\* F6: a pass never removes a tree whose root started a step.
StepTreeKept == removed \cap stepped = {}

\* F7: a pass never removes what it cannot prove unprotected: nothing while the ledger cannot be read, since which
\* roots started a step is then not known (the entry it reads may predate them).
NoBlindRemoval == blindRemoved = {}
==================================================================================
