------------------------------- MODULE LedgerJournal -------------------------------
(*
 * The ledger's kept writes (mods/orchestrate/process/ledger-store.ts over ledger-journal.ts), as landed at
 * 1eb589175ef7. A write is kept once its line is on the journal (keepAll appends, then holds it); one fiber lands the
 * oldest (applied, then gone: its "landed" line); past JOURNAL_CAP the oldest are dropped in the same step that kept
 * the newest (capped under journalLock) and counted once; a start reads the journal back (load) and lands it again.
 * Command ids make a landing idempotent: the binary answers a command it has seen as it did the first time (Apply).
 *
 * Writes are numbered in the order they are made. AtomicCap = FALSE is the design before round 4's fix: the drop
 * read the oldest past the cap after the lock, so two writes kept together dropped (and counted) the same ones.
 *
 * Check: bun scripts/spec.ts mods/orchestrate/LedgerJournal.tla
 * Conformance of a real run: mods/orchestrate/process/journal.test.ts (tests/spec-trace.ts).
 *
 * @reads mods/orchestrate/process/ledger-store.ts mods/orchestrate/process/ledger-journal.ts
 *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  MaxWrites,   \* writes made in a behaviour
  Cap,         \* JOURNAL_CAP
  Kinds,       \* how a process stops: every kind loses its memory and keeps its journal
  AtomicCap    \* the drop is part of the keep's step (TRUE: as landed)

VARIABLES
  made,      \* writes made so far: 1..made
  making,    \* writes made whose append has not returned (write() before keepAll)
  journal,   \* the kept lines on disk with no landed line after them, oldest first
  pending,   \* what the process holds to land, oldest first (journal's and offDisk's)
  offDisk,   \* writes the journal could not take: in memory only
  rows,      \* the commands the ledger applied, in order
  applying,  \* the write the fiber applied and has not yet marked gone (0: none)
  capping,   \* AtomicCap = FALSE: the oldest past the cap each keep read, not yet dropped
  dropped,   \* writes dropped past the cap
  counted,   \* drops counted by the log lines (the episode's count, summed)
  kept,      \* writes whose journal append succeeded: promised to outlive the process
  up,        \* the process runs
  loaded,    \* the start read the journal back
  ledgerUp   \* the ledger takes writes

vars == <<made, making, journal, pending, offDisk, rows, applying, capping, dropped, counted, kept, up, loaded, ledgerUp>>

Writes == 1..MaxWrites
Range(s) == {s[i] : i \in DOMAIN s}
Without(s, gone) == SelectSeq(s, LAMBDA w : w \notin gone)
\* Writes keep their order: concurrent calls append one at a time (journalLock), numbered in the order they append.
First(S) == CHOOSE w \in S : \A v \in S : w <= v
Oldest(s) == {s[i] : i \in 1..(IF Len(s) > Cap THEN Len(s) - Cap ELSE 0)}

TypeOK ==
  /\ made \in 0..MaxWrites /\ making \subseteq Writes /\ kept \subseteq Writes /\ dropped \subseteq Writes
  /\ journal \in Seq(Writes) /\ pending \in Seq(Writes) /\ offDisk \in Seq(Writes) /\ rows \in Seq(Writes)
  /\ applying \in 0..MaxWrites /\ counted \in Nat /\ up \in BOOLEAN /\ loaded \in BOOLEAN /\ ledgerUp \in BOOLEAN

Init ==
  /\ made = 0 /\ making = {} /\ journal = << >> /\ pending = << >> /\ offDisk = << >> /\ rows = << >>
  /\ applying = 0 /\ capping = << >> /\ dropped = {} /\ counted = 0 /\ kept = {}
  /\ up = FALSE /\ loaded = FALSE /\ ledgerUp = FALSE

\* The process starts: nothing held until the journal is read back (Replay).
Start ==
  /\ ~up /\ up' = TRUE /\ loaded' = FALSE
  /\ UNCHANGED <<made, making, journal, pending, offDisk, rows, applying, capping, dropped, counted, kept, ledgerUp>>

\* load: every kept line with no landed line after it, held in order; past the cap the oldest dropped (capped).
Replay ==
  LET gone == Oldest(journal) IN
  /\ up /\ ~loaded /\ loaded' = TRUE
  /\ pending' = Without(journal, gone) /\ journal' = Without(journal, gone)
  /\ dropped' = dropped \cup gone /\ counted' = counted + Cardinality(gone)
  /\ UNCHANGED <<made, making, offDisk, rows, applying, capping, kept, up, ledgerUp>>

\* LedgerStore.write: a write is made (its append comes next).
Keep ==
  /\ up /\ loaded /\ made < MaxWrites
  /\ made' = made + 1 /\ making' = making \cup {made + 1}
  /\ UNCHANGED <<journal, pending, offDisk, rows, applying, capping, dropped, counted, kept, up, loaded, ledgerUp>>

\* keepAll, the append succeeded: the writes the journal could not take before, then this one, on disk and held;
\* as landed, the oldest past the cap dropped in the same step (capped).
AppendOk(w) ==
  LET onDisk == journal \o offDisk \o <<w>>
      held == Append(pending, w)
      gone == Oldest(held)
  IN
  /\ w \in making /\ w = First(making) /\ making' = making \ {w}
  /\ kept' = kept \cup Range(offDisk) \cup {w}
  /\ offDisk' = << >>
  /\ IF AtomicCap
       THEN /\ pending' = Without(held, gone) /\ journal' = Without(onDisk, gone)
            /\ dropped' = dropped \cup gone /\ counted' = counted + Cardinality(gone) /\ capping' = capping
       ELSE /\ pending' = held /\ journal' = onDisk /\ capping' = Append(capping, gone)
            /\ UNCHANGED <<dropped, counted>>
  /\ UNCHANGED <<made, rows, applying, up, loaded, ledgerUp>>

\* keepAll, the append failed (JournalUnwritable): held in memory only, tried while the process lives.
AppendFails(w) ==
  LET held == Append(pending, w)
      gone == Oldest(held)
  IN
  /\ w \in making /\ w = First(making) /\ making' = making \ {w}
  /\ IF AtomicCap
       THEN /\ pending' = Without(held, gone) /\ offDisk' = Without(Append(offDisk, w), gone)
            /\ journal' = Without(journal, gone)
            /\ dropped' = dropped \cup gone /\ counted' = counted + Cardinality(gone) /\ capping' = capping
       ELSE /\ pending' = held /\ offDisk' = Append(offDisk, w) /\ capping' = Append(capping, gone)
            /\ UNCHANGED <<journal, dropped, counted>>
  /\ UNCHANGED <<made, rows, applying, kept, up, loaded, ledgerUp>>

\* AtomicCap = FALSE only: the drop the keep read, taken after the lock and counted as read.
DropOldestAtCap ==
  LET gone == Head(capping) IN
  /\ ~AtomicCap /\ up /\ capping /= << >>
  /\ capping' = Tail(capping)
  /\ pending' = Without(pending, gone) /\ journal' = Without(journal, gone) /\ offDisk' = Without(offDisk, gone)
  /\ dropped' = dropped \cup gone /\ counted' = counted + Cardinality(gone)
  /\ UNCHANGED <<made, making, rows, applying, kept, up, loaded, ledgerUp>>

\* The fiber applies the oldest held write; the binary applies a command id once (it answers a repeat as before).
RetryLands ==
  /\ up /\ loaded /\ ledgerUp /\ applying = 0 /\ pending /= << >>
  /\ applying' = Head(pending)
  /\ rows' = IF Head(pending) \in Range(rows) THEN rows ELSE Append(rows, Head(pending))
  /\ UNCHANGED <<made, making, journal, pending, offDisk, capping, dropped, counted, kept, up, loaded, ledgerUp>>

\* goneNow after a landing: off what is held, its landed line on the journal (the file emptied when none waits).
Landed ==
  /\ up /\ applying /= 0
  /\ applying' = 0
  /\ pending' = Without(pending, {applying}) /\ journal' = Without(journal, {applying})
  /\ offDisk' = Without(offDisk, {applying})
  /\ UNCHANGED <<made, making, rows, capping, dropped, counted, kept, up, loaded, ledgerUp>>

\* Any stop (clean, SIGTERM, past its deadline, SIGKILL, torn mid-line): memory goes, the journal stays; a write
\* whose append had not returned was never kept (a torn last line is skipped at load).
Stop(kind) ==
  /\ up /\ up' = FALSE /\ loaded' = FALSE
  /\ making' = {} /\ pending' = << >> /\ offDisk' = << >> /\ applying' = 0 /\ capping' = << >>
  /\ UNCHANGED <<made, journal, rows, dropped, counted, kept, ledgerUp>>

LedgerFaultBegins == ledgerUp /\ ledgerUp' = FALSE /\ UNCHANGED <<made, making, journal, pending, offDisk, rows, applying, capping, dropped, counted, kept, up, loaded>>
LedgerFaultClears == ~ledgerUp /\ ledgerUp' = TRUE /\ UNCHANGED <<made, making, journal, pending, offDisk, rows, applying, capping, dropped, counted, kept, up, loaded>>

Next ==
  \/ Start \/ Replay \/ Keep \/ DropOldestAtCap \/ RetryLands \/ Landed \/ LedgerFaultBegins \/ LedgerFaultClears
  \/ \E w \in Writes : AppendOk(w) \/ AppendFails(w)
  \/ \E kind \in Kinds : Stop(kind)

Spec == Init /\ [][Next]_vars

\* Nothing called kept is lost while the journal is writable: each kept write landed, is on the journal, or was dropped.
NothingKeptLost == kept \subseteq Range(rows) \cup Range(journal) \cup dropped

\* A write lands at most once.
LandsOnce == \A i, j \in DOMAIN rows : i /= j => rows[i] /= rows[j]

\* Each dropped write is counted once.
DropCountedOnce == counted = Cardinality(dropped)

\* What is held is the newest Cap: never more, and every dropped write is older than every held one.
NewestKept == Len(pending) <= Cap /\ \A d \in dropped : \A i \in DOMAIN pending : d < pending[i]
==================================================================================
