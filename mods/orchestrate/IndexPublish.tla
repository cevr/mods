------------------------------- MODULE IndexPublish -------------------------------
(*
 * Coalesced non-blocking retention index publishing (cmd/orchestrate/server.ts).
 *
 * Commitment writes (lane, decide, defer, add, ...) must never block on retention index
 * publishing or serialize across sessions behind the publisher lock. Instead:
 *   1. Each write commits to the store, advances a strictly monotonic stamp (mark >= now,
 *      mark > lastStamp), touches the record's .written mark to that stamp, increments
 *      writeGen, and signals the background publisher without waiting.
 *   2. One background publisher runs at a time: it captures targetGen and stamp BEFORE
 *      reading the store/ledger/lanes, reads at that generation, and only writes the
 *      index entry if writeGen has not moved (otherwise it loops immediately to re-read,
 *      coalescing any burst of concurrent writes into one follow-up pass).
 *   3. On clean shutdown the finalizer flushes while publishedGen < writeGen; on a crash
 *      the .written mark stays strictly newer than any stale entry, so freshOf = FALSE
 *      and retention conservatively keeps every session of the location.
 *
 * Check: bun scripts/spec.ts mods/orchestrate/IndexPublish.tla
 *
 * @reads cmd/orchestrate/server.ts mods/orchestrate/retention-index.ts
 *)
EXTENDS Naturals

CONSTANTS
  MaxWrites,       \* total commitment writes across sessions
  BlockingWriter,  \* mutant: writer gated on ~publishing (the old serial queue bug)
  StampAtEnd,      \* mutant: publisher stamps entry.at at write time instead of before read
  ReloopOnDirty    \* mutant: FALSE skips re-reading when a write lands mid-publish

VARIABLES
  now,             \* logical clock (non-decreasing, may stay equal across same-ms steps)
  writeGen,        \* monotonic generation of committed record writes
  lastStamp,       \* shared strictly-monotonic stamp across touch and publish
  changedAt,       \* .written file mtime (0 before any write)
  publishing,      \* TRUE while background publisher is in its read phase
  pubTargetGen,    \* writeGen captured at start of publish read
  pubEntryAt,      \* timestamp captured at start of publish read (used when ~StampAtEnd)
  dirty,           \* wake signal pending for background publisher
  entryGen,        \* generation reflected by the last written storage entry (0 = initial/empty)
  entryAt,         \* timestamp on the last written storage entry (0 = none)
  hasEntry,        \* whether storage holds an entry
  writerBlocked,   \* TRUE if a writer was forced to wait on publishing (BlockingWriter mutant)
  phase            \* "running" | "closing" | "stopped" | "crashed"

vars == <<now, writeGen, lastStamp, changedAt, publishing, pubTargetGen, pubEntryAt, dirty, entryGen, entryAt, hasEntry, writerBlocked, phase>>

Max(a, b) == IF a >= b THEN a ELSE b
Fresh == hasEntry /\ (changedAt = 0 \/ changedAt <= entryAt)

TypeOK ==
  /\ now \in 0..(MaxWrites + 4)
  /\ writeGen \in 0..MaxWrites
  /\ lastStamp \in 0..(MaxWrites * 3 + 6)
  /\ changedAt \in 0..(MaxWrites * 3 + 6)
  /\ publishing \in BOOLEAN
  /\ pubTargetGen \in 0..MaxWrites
  /\ pubEntryAt \in 0..(MaxWrites * 3 + 6)
  /\ dirty \in BOOLEAN
  /\ entryGen \in 0..MaxWrites
  /\ entryAt \in 0..(MaxWrites * 3 + 6)
  /\ hasEntry \in BOOLEAN
  /\ writerBlocked \in BOOLEAN
  /\ phase \in {"running", "closing", "stopped", "crashed"}

Init ==
  /\ now = 1
  /\ writeGen = 0
  /\ lastStamp = 0
  /\ changedAt = 0
  /\ publishing = FALSE
  /\ pubTargetGen = 0
  /\ pubEntryAt = 0
  /\ dirty = TRUE
  /\ entryGen = 0
  /\ entryAt = 0
  /\ hasEntry = FALSE
  /\ writerBlocked = FALSE
  /\ phase = "running"

\* Wall clock may tick forward (bounded so the state space is finite).
Tick ==
  /\ phase = "running"
  /\ now < MaxWrites + 2
  /\ now' = now + 1
  /\ UNCHANGED <<writeGen, lastStamp, changedAt, publishing, pubTargetGen, pubEntryAt, dirty, entryGen, entryAt, hasEntry, writerBlocked, phase>>

\* A session commits a write: records .written mark and signals publisher.
\* Under BlockingWriter = FALSE, a writer NEVER waits on publishing.
WriteCommit ==
  /\ phase = "running"
  /\ writeGen < MaxWrites
  /\ IF BlockingWriter /\ publishing
       THEN /\ writerBlocked' = TRUE
            /\ UNCHANGED <<now, writeGen, lastStamp, changedAt, publishing, pubTargetGen, pubEntryAt, dirty, entryGen, entryAt, hasEntry, phase>>
       ELSE LET nextStamp == IF StampAtEnd THEN now ELSE Max(now, lastStamp + 1)
            IN /\ writeGen' = writeGen + 1
               /\ lastStamp' = Max(lastStamp, nextStamp)
               /\ changedAt' = nextStamp
               /\ dirty' = TRUE
               /\ UNCHANGED <<now, publishing, pubTargetGen, pubEntryAt, entryGen, entryAt, hasEntry, writerBlocked, phase>>

\* Background publisher begins reading state (at startup, on dirty wake, or during clean close).
PublishBegin ==
  /\ phase \in {"running", "closing"}
  /\ ~publishing
  /\ (dirty \/ ~hasEntry)
  /\ LET capturedAt == Max(now, changedAt)
     IN /\ publishing' = TRUE
        /\ pubTargetGen' = writeGen
        /\ pubEntryAt' = capturedAt
        /\ lastStamp' = Max(lastStamp, capturedAt)
        /\ dirty' = FALSE
        /\ UNCHANGED <<now, writeGen, changedAt, entryGen, entryAt, hasEntry, writerBlocked, phase>>

\* Background publisher finishes reading and conditionally commits storage entry.
PublishFinish ==
  /\ phase \in {"running", "closing"}
  /\ publishing
  /\ publishing' = FALSE
  /\ IF ~StampAtEnd /\ writeGen /= pubTargetGen
       \* A newer write landed while reading: skip stale write; re-loop if ReloopOnDirty.
       THEN /\ dirty' = IF ReloopOnDirty THEN TRUE ELSE FALSE
            /\ UNCHANGED <<now, writeGen, lastStamp, changedAt, pubTargetGen, pubEntryAt, entryGen, entryAt, hasEntry, writerBlocked, phase>>
       ELSE LET stamped == IF StampAtEnd THEN Max(now, lastStamp) ELSE pubEntryAt
            IN /\ entryGen' = pubTargetGen
               /\ entryAt' = stamped
               /\ hasEntry' = TRUE
               /\ dirty' = IF ReloopOnDirty /\ writeGen /= pubTargetGen THEN TRUE ELSE dirty
               /\ UNCHANGED <<now, writeGen, lastStamp, changedAt, pubTargetGen, pubEntryAt, writerBlocked, phase>>

\* Clean shutdown begins (plugin scope finalizer flushes pending publish).
BeginClose ==
  /\ phase = "running"
  /\ phase' = "closing"
  /\ UNCHANGED <<now, writeGen, lastStamp, changedAt, publishing, pubTargetGen, pubEntryAt, dirty, entryGen, entryAt, hasEntry, writerBlocked>>

\* Clean shutdown completes once no publish is in flight and no dirty flag remains.
FinishClose ==
  /\ phase = "closing"
  /\ ~publishing
  /\ ~dirty
  /\ hasEntry
  /\ phase' = "stopped"
  /\ UNCHANGED <<now, writeGen, lastStamp, changedAt, publishing, pubTargetGen, pubEntryAt, dirty, entryGen, entryAt, hasEntry, writerBlocked>>

\* Sudden crash at any moment: loses memory (finalizer never runs), keeps storage & .written.
Crash ==
  /\ phase \in {"running", "closing"}
  /\ phase' = "crashed"
  /\ publishing' = FALSE
  /\ UNCHANGED <<now, writeGen, lastStamp, changedAt, pubTargetGen, pubEntryAt, dirty, entryGen, entryAt, hasEntry, writerBlocked>>

Next ==
  \/ Tick
  \/ WriteCommit
  \/ PublishBegin
  \/ PublishFinish
  \/ BeginClose
  \/ FinishClose
  \/ Crash

Spec == Init /\ [][Next]_vars

\* ── Invariants ──

\* Law 2b: A writer never blocks on an in-flight publish.
WritersNeverBlock == ~writerBlocked

\* Safety: Whenever retention considers the entry fresh (changedAt <= entryAt),
\* the entry must reflect every committed write (never a stale pre-write snapshot).
NoStaleFresh == Fresh => (entryGen = writeGen)

\* Clean shutdown (retention-cold): After clean close, entry is fresh and up to date.
CleanShutdownFresh == (phase = "stopped") => (Fresh /\ entryGen = writeGen)

\* Crash safety: After a crash, either the entry reflects all writes OR freshOf is FALSE
\* (so retention conservatively keeps all sessions of the location).
CrashSafe == (phase = "crashed") => (entryGen = writeGen \/ ~Fresh)

=============================================================================
