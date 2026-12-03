---------------------------- MODULE RetentionProtection ----------------------------
(*
 * Session retention's protection of orchestrate step trees, as landed at 1eb589175ef7: the memory plugin's pass
 * (mods/memory/opencode/retention.ts, the "orchestrate.index" source) keeps a stale tree only when a FRESH index entry
 * of its location names it, or says the ledger could not be read (ledgerUnread). The entry is written by the
 * location's orchestrate copy (cmd/orchestrate/server.ts publishIndex): at its start, after each record change
 * (indexChanged) and every REWRITE_EVERY (5 minutes; REREAD_EVERY after a ledger it could not read). It outlives the
 * copy in plugin storage and stays fresh while its record file is unmarked (retention-index.ts freshOf).
 *
 * One location, its trees by root. Timing guards (START_QUIET_MS, the rewrite timer) are left out: the model asks
 * whether the order of steps alone can break the promise; the verifier found F6 and F7 with them in place or off.
 *
 * Check: bun scripts/spec.ts mods/memory/RetentionProtection.tla
 *
 * @reads mods/memory/retention.ts mods/memory/opencode/retention.ts mods/memory/sweep.ts
 * @reads mods/orchestrate/retention-index.ts mods/orchestrate/ledger/step-log.ts cmd/orchestrate/server.ts
 *)
EXTENDS FiniteSets

CONSTANT Trees            \* the roots of the location's session trees

VARIABLES
  stepped,       \* roots that started an orchestrate step: their rows are in the ledger
  ledgerOk,      \* the ledger can be read
  open,          \* the location's orchestrate copy runs (its server is up and the location open)
  entry,         \* the location's index entry in plugin storage
  marked,        \* the record changed after the entry was written: the entry is not fresh
  old,           \* trees whose newest activity is past the retention
  removed,       \* trees a pass removed
  blindRemoved   \* trees a pass removed while the ledger could not be read

vars == <<stepped, ledgerOk, open, entry, marked, old, removed, blindRemoved>>

NoEntry == [written |-> FALSE, knows |-> {}, blind |-> FALSE]

\* publishIndex: the sessions that started a step, read from the ledger; none and ledgerUnread when it cannot be read.
Written == [written |-> TRUE, knows |-> IF ledgerOk THEN stepped ELSE {}, blind |-> ~ledgerOk]

TypeOK ==
  /\ stepped \subseteq Trees /\ old \subseteq Trees /\ removed \subseteq Trees /\ blindRemoved \subseteq removed
  /\ ledgerOk \in BOOLEAN /\ open \in BOOLEAN /\ marked \in BOOLEAN
  /\ entry \in [written : BOOLEAN, knows : SUBSET Trees, blind : BOOLEAN]

Init ==
  /\ stepped = {} /\ ledgerOk = TRUE /\ open = TRUE
  /\ entry = NoEntry /\ marked = FALSE
  /\ old = {} /\ removed = {} /\ blindRemoved = {}

\* A root starts a unit's step (orchestrate's step log writes its row). It does not rewrite the entry.
StepStart(t) ==
  /\ open /\ ledgerOk /\ t \notin stepped /\ t \notin removed
  /\ stepped' = stepped \cup {t}
  /\ old' = old \ {t}
  /\ UNCHANGED <<ledgerOk, open, entry, marked, removed, blindRemoved>>

\* A commitment changes: the writer marks the record (RecordFile.touch); indexChanged's rewrite is IndexWrite.
RecordChange ==
  /\ open
  /\ marked' = TRUE
  /\ UNCHANGED <<stepped, ledgerOk, open, entry, old, removed, blindRemoved>>

\* publishIndex, at a start, after a record change or by its timer.
IndexWrite ==
  /\ open
  /\ entry' = Written
  /\ marked' = FALSE
  /\ UNCHANGED <<stepped, ledgerOk, open, old, removed, blindRemoved>>

\* The server stops; it starts again with the location open, or the location is not opened again.
ServerRestart ==
  /\ open' \in BOOLEAN
  /\ UNCHANGED <<stepped, ledgerOk, entry, marked, old, removed, blindRemoved>>

LedgerFaultBegins ==
  /\ ledgerOk /\ ledgerOk' = FALSE
  /\ UNCHANGED <<stepped, open, entry, marked, old, removed, blindRemoved>>

LedgerFaultClears ==
  /\ ~ledgerOk /\ ledgerOk' = TRUE
  /\ UNCHANGED <<stepped, open, entry, marked, old, removed, blindRemoved>>

\* A month passes with no activity in the tree. An open location's timer rewrote its entry meanwhile.
TreeAges(t) ==
  /\ t \notin old /\ t \notin removed
  /\ old' = old \cup {t}
  /\ entry' = IF open THEN Written ELSE entry
  /\ marked' = IF open THEN FALSE ELSE marked
  /\ UNCHANGED <<stepped, ledgerOk, open, removed, blindRemoved>>

\* One pass over a stale tree (retention.ts with the "orchestrate.index" source): kept when no fresh entry covers its
\* location (project-not-indexed), when the entry says the ledger was unread, or when the entry names it; else removed.
Covered == entry.written /\ ~marked
RetentionPass(t) ==
  /\ t \in old \ removed
  /\ Covered /\ ~entry.blind /\ t \notin entry.knows
  /\ removed' = removed \cup {t}
  /\ blindRemoved' = IF ledgerOk THEN blindRemoved ELSE blindRemoved \cup {t}
  /\ UNCHANGED <<stepped, ledgerOk, open, entry, marked, old>>

Next ==
  \/ \E t \in Trees : StepStart(t) \/ TreeAges(t) \/ RetentionPass(t)
  \/ RecordChange \/ IndexWrite \/ ServerRestart \/ LedgerFaultBegins \/ LedgerFaultClears

Spec == Init /\ [][Next]_vars

\* F6: a pass never removes a tree whose root started a step.
StepTreeKept == removed \cap stepped = {}

\* F7: a pass never removes what it cannot prove unprotected: nothing while the ledger cannot be read, since which
\* roots started a step is then not known (the entry it reads may predate them).
NoBlindRemoval == blindRemoved = {}
==================================================================================
