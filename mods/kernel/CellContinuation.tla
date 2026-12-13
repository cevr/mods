--------------------------- MODULE CellContinuation ---------------------------
(*
 * A kernel session on the psychoscript engine where a cell ends when its top
 * level ends: the work its top level started and did not await runs on as the
 * session's continuation (one per cell that left work), with no cell open.
 * Cells, continuations, their tool calls, wakes, compute cuts, worker stops
 * and starts, and snapshot (suspend) and restore interleave freely.
 *
 * Steps, each atomic in the design:
 *   OpenCell    a cell begins (one at a time);
 *   AwaitCont   the open cell awaits a continuation's promise at its top level
 *               (what a second cell sees of a continuation: its promise, live);
 *   AwaitEnds   that continuation ended: the cell's top level goes on;
 *   EndTop      the cell's top level ends: the cell answers now. If it left
 *               work, that work becomes a continuation waiting on its call,
 *               or, past the live bound, is refused by name in this answer;
 *   Settle      a continuation's call answers (calls are the host's: they run
 *               on while the worker is down);
 *   Resume      a waiting continuation whose call answered runs;
 *   Write       a running continuation writes output: its wake owns it;
 *   Again       a running continuation makes another call and waits on it;
 *   End         a running continuation ends: the host hears it and wakes the
 *               session at once, with its handle (the wake is the host's);
 *   Cut         a continuation at the compute bound is cut by name, and wakes;
 *   Save        the session is suspended to a snapshot (no continuation mid-
 *               compute: a save waits for a moment, the next await);
 *   Stop        the worker stops: the continuations the snapshot does not hold
 *               are lost by name, and wake; a call in flight may die with it;
 *   OldDies     (mutant resumeBeforeStop only) the old process exits later;
 *   Start       a new worker restores the snapshot: each continuation the host
 *               has not seen end comes back waiting; one whose call died re-
 *               runs the call (idempotent) or is lost by name.
 *
 * Mutant modes (each breaks one invariant, its cfg expects it):
 *   "none"             the design
 *   "hold"             today's worker: a cell stays open until its calls settle
 *   "countWaiting"     the compute bound counts a continuation's waiting
 *   "outputToCell"     a continuation's output lands in whatever cell is open
 *   "silentCrash"      a stop drops the unsaved continuations without a word
 *   "noLostOnRestore"  a restored continuation waits on a call that died
 *   "reviveEnded"      a restore brings back a continuation that already ended
 *   "resumeBeforeStop" the new worker starts before the old one has exited
 *   "rearmTwice"       a restore arms the saved timers again (the measured bug)
 *
 * Check: bun scripts/spec.ts mods/kernel/CellContinuation.tla
 *
 * @reads mods/kernel/worker/psycho.ts mods/kernel/worker/psycho-prelude.psycho.txt mods/kernel/worker/workers.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS Mutant, Conts, MaxLive, Bound, MaxGen

VARIABLES up, gen, cell, awaiting, next, cs, call, home, snap, wakes, compute, cutWhile, named, timers, refusedAt, strayOut, oldCopy

vars == <<up, gen, cell, awaiting, next, cs, call, home, snap, wakes, compute, cutWhile, named, timers, refusedAt, strayOut, oldCopy>>

Live == {"waiting", "running"}
Ended == {"done", "cut", "lost"}
LiveSet == {c \in Conts : cs[c] \in Live}
Limit == MaxLive

TypeOK ==
  /\ up \in BOOLEAN
  /\ gen \in 0..MaxGen
  /\ cell \in {"idle", "top", "held"}
  /\ awaiting \in Conts \cup {0}
  /\ next \in 1..(Cardinality(Conts) + 1)
  /\ cs \in [Conts -> {"none", "waiting", "running", "done", "cut", "lost", "refused"}]
  /\ call \in [Conts -> {"none", "inflight", "settled", "dead"}]
  /\ home \in [Conts -> -1..MaxGen]
  /\ snap \in [Conts -> BOOLEAN]
  /\ wakes \in [Conts -> 0..3]
  /\ compute \in [Conts -> 0..Bound]
  /\ cutWhile \in [Conts -> {"", "running", "waiting"}]
  /\ named \in [Conts -> BOOLEAN]
  /\ timers \in 0..(2 * Cardinality(Conts))
  /\ refusedAt \in {"none", "start", "restore"}
  /\ strayOut \in BOOLEAN
  /\ oldCopy \in [Conts -> BOOLEAN]

Init ==
  /\ up = TRUE
  /\ gen = 0
  /\ cell = "idle"
  /\ awaiting = 0
  /\ next = 1
  /\ cs = [c \in Conts |-> "none"]
  /\ call = [c \in Conts |-> "none"]
  /\ home = [c \in Conts |-> -1]
  /\ snap = [c \in Conts |-> FALSE]
  /\ wakes = [c \in Conts |-> 0]
  /\ compute = [c \in Conts |-> 0]
  /\ cutWhile = [c \in Conts |-> ""]
  /\ named = [c \in Conts |-> FALSE]
  /\ timers = 0
  /\ refusedAt = "none"
  /\ strayOut = FALSE
  /\ oldCopy = [c \in Conts |-> FALSE]

Keep == <<up, gen, home, snap, oldCopy>>

OpenCell ==
  /\ up /\ cell = "idle"
  /\ cell' = "top"
  /\ UNCHANGED <<up, gen, awaiting, next, cs, call, home, snap, wakes, compute, cutWhile, named, timers, refusedAt, strayOut, oldCopy>>

AwaitCont(c) ==
  /\ up /\ cell = "top" /\ awaiting = 0 /\ cs[c] \in Live
  /\ awaiting' = c
  /\ UNCHANGED <<up, gen, cell, next, cs, call, home, snap, wakes, compute, cutWhile, named, timers, refusedAt, strayOut, oldCopy>>

AwaitEnds ==
  /\ awaiting # 0 /\ cs[awaiting] \notin Live
  /\ awaiting' = 0
  /\ UNCHANGED <<up, gen, cell, next, cs, call, home, snap, wakes, compute, cutWhile, named, timers, refusedAt, strayOut, oldCopy>>

\* The top level ends with nothing left: the cell answers.
EndTopClean ==
  /\ up /\ cell = "top" /\ awaiting = 0
  /\ cell' = "idle"
  /\ UNCHANGED <<up, gen, awaiting, next, cs, call, home, snap, wakes, compute, cutWhile, named, timers, refusedAt, strayOut, oldCopy>>

\* The top level ends with a call it did not await: a continuation, or a refusal by name past the bound.
EndTopLeaving ==
  /\ up /\ cell = "top" /\ awaiting = 0 /\ next \in Conts
  /\ LET c == next IN
     IF Cardinality(LiveSet) < MaxLive /\ timers < Limit
     THEN /\ cs' = [cs EXCEPT ![c] = "waiting"]
          /\ call' = [call EXCEPT ![c] = "inflight"]
          /\ home' = [home EXCEPT ![c] = gen]
          /\ timers' = timers + 1
          /\ cell' = IF Mutant = "hold" THEN "held" ELSE "idle"
          /\ UNCHANGED <<named, refusedAt>>
     ELSE /\ cs' = [cs EXCEPT ![c] = "refused"]
          /\ named' = [named EXCEPT ![c] = TRUE]
          /\ refusedAt' = "start"
          /\ cell' = "idle"
          /\ UNCHANGED <<call, home, timers>>
  /\ next' = next + 1
  /\ UNCHANGED <<up, gen, awaiting, snap, wakes, compute, cutWhile, strayOut, oldCopy>>

\* Mutant hold: the cell answers only once the work it left has settled.
Release ==
  /\ cell = "held" /\ \A c \in Conts : cs[c] \notin Live \/ call[c] # "inflight"
  /\ cell' = "idle"
  /\ UNCHANGED <<up, gen, awaiting, next, cs, call, home, snap, wakes, compute, cutWhile, named, timers, refusedAt, strayOut, oldCopy>>

Settle(c) ==
  /\ call[c] = "inflight"
  /\ call' = [call EXCEPT ![c] = "settled"]
  /\ UNCHANGED <<up, gen, cell, awaiting, next, cs, home, snap, wakes, compute, cutWhile, named, timers, refusedAt, strayOut, oldCopy>>

Resume(c) ==
  /\ up /\ home[c] = gen /\ cs[c] = "waiting" /\ call[c] = "settled"
  /\ cs' = [cs EXCEPT ![c] = "running"]
  /\ call' = [call EXCEPT ![c] = "none"]
  /\ UNCHANGED <<up, gen, cell, awaiting, next, home, snap, wakes, compute, cutWhile, named, timers, refusedAt, strayOut, oldCopy>>

Write(c) ==
  /\ up /\ home[c] = gen /\ cs[c] = "running" /\ ~strayOut
  /\ strayOut' = (Mutant = "outputToCell" /\ cell = "top")
  /\ UNCHANGED <<up, gen, cell, awaiting, next, cs, call, home, snap, wakes, compute, cutWhile, named, timers, refusedAt, oldCopy>>

Again(c) ==
  /\ up /\ home[c] = gen /\ cs[c] = "running" /\ compute[c] < Bound
  /\ compute' = [compute EXCEPT ![c] = compute[c] + 1]
  /\ cs' = [cs EXCEPT ![c] = "waiting"]
  /\ call' = [call EXCEPT ![c] = "inflight"]
  /\ UNCHANGED <<up, gen, cell, awaiting, next, home, snap, wakes, cutWhile, named, timers, refusedAt, strayOut, oldCopy>>

End(c) ==
  /\ up /\ home[c] = gen /\ cs[c] = "running"
  /\ cs' = [cs EXCEPT ![c] = "done"]
  /\ wakes' = [wakes EXCEPT ![c] = wakes[c] + 1]
  /\ timers' = timers - 1
  /\ UNCHANGED <<up, gen, cell, awaiting, next, call, home, snap, compute, cutWhile, named, refusedAt, strayOut, oldCopy>>

\* Waiting is never compute; mutant countWaiting counts it.
Tick(c) ==
  /\ Mutant = "countWaiting" /\ up /\ home[c] = gen /\ cs[c] = "waiting" /\ compute[c] < Bound
  /\ compute' = [compute EXCEPT ![c] = compute[c] + 1]
  /\ UNCHANGED <<up, gen, cell, awaiting, next, cs, call, home, snap, wakes, cutWhile, named, timers, refusedAt, strayOut, oldCopy>>

Cut(c) ==
  /\ up /\ home[c] = gen /\ compute[c] = Bound
  /\ (cs[c] = "running" \/ (Mutant = "countWaiting" /\ cs[c] = "waiting"))
  /\ cs' = [cs EXCEPT ![c] = "cut"]
  /\ cutWhile' = [cutWhile EXCEPT ![c] = cs[c]]
  /\ named' = [named EXCEPT ![c] = TRUE]
  /\ wakes' = [wakes EXCEPT ![c] = wakes[c] + 1]
  /\ call' = [call EXCEPT ![c] = "none"]
  /\ timers' = timers - 1
  /\ UNCHANGED <<up, gen, cell, awaiting, next, home, snap, compute, refusedAt, strayOut, oldCopy>>

Save ==
  /\ up /\ \A c \in Conts : cs[c] # "running"
  /\ snap' = [c \in Conts |-> cs[c] \in Live]
  /\ UNCHANGED <<up, gen, cell, awaiting, next, cs, call, home, wakes, compute, cutWhile, named, timers, refusedAt, strayOut, oldCopy>>

\* The worker stops (a restart or a crash): an open cell goes with it. A call in flight may die (dead) or the host
\* may keep it. A live continuation the snapshot lacks is lost by name and wakes (silentCrash: dropped unsaid).
Stop ==
  /\ up
  /\ \E dies \in SUBSET {c \in Conts : call[c] = "inflight"} :
       call' = [c \in Conts |-> IF c \in dies THEN "dead" ELSE call[c]]
  /\ LET dropped == {c \in Conts : cs[c] \in Live /\ ~snap[c]} IN
     IF Mutant = "silentCrash"
     THEN UNCHANGED <<cs, named, wakes>>
     ELSE /\ cs' = [c \in Conts |-> IF c \in dropped THEN "lost" ELSE cs[c]]
          /\ named' = [c \in Conts |-> named[c] \/ c \in dropped]
          /\ wakes' = [c \in Conts |-> IF c \in dropped THEN wakes[c] + 1 ELSE wakes[c]]
  /\ up' = FALSE
  /\ cell' = "idle"
  /\ awaiting' = 0
  /\ oldCopy' = [c \in Conts |-> Mutant = "resumeBeforeStop" /\ cs[c] \in Live]
  /\ timers' = 0
  /\ UNCHANGED <<gen, next, home, snap, compute, cutWhile, refusedAt, strayOut>>

OldDies ==
  /\ \E c \in Conts : oldCopy[c]
  /\ oldCopy' = [c \in Conts |-> FALSE]
  /\ UNCHANGED <<up, gen, cell, awaiting, next, cs, call, home, snap, wakes, compute, cutWhile, named, timers, refusedAt, strayOut>>

\* The new worker restores the snapshot. Back: each saved continuation the host has not seen end (reviveEnded: every
\* saved one). One whose call died re-runs it (an idempotent call) or is lost by name (noLostOnRestore: waits on it).
Start ==
  /\ ~up /\ gen < MaxGen
  /\ (Mutant # "resumeBeforeStop") => \A c \in Conts : ~oldCopy[c]
  /\ LET back == {c \in Conts : snap[c] /\ (cs[c] \in Live \/ (Mutant = "reviveEnded" /\ cs[c] \in Ended))}
         armed == IF Mutant = "rearmTwice" THEN 2 * Cardinality(back) ELSE Cardinality(back)
     IN \E rerun \in SUBSET {c \in back : call[c] = "dead"} :
        LET lostNow == IF Mutant = "noLostOnRestore" THEN {} ELSE {c \in back : call[c] = "dead"} \ rerun IN
        /\ cs' = [c \in Conts |-> IF c \in lostNow THEN "lost" ELSE IF c \in back THEN "waiting" ELSE cs[c]]
        /\ call' = [c \in Conts |-> IF c \in rerun THEN "inflight" ELSE IF c \in lostNow THEN "none" ELSE IF c \in back /\ call[c] = "none" THEN "settled" ELSE call[c]]
        /\ named' = [c \in Conts |-> named[c] \/ c \in lostNow]
        /\ wakes' = [c \in Conts |-> IF c \in lostNow THEN wakes[c] + 1 ELSE wakes[c]]
        /\ home' = [c \in Conts |-> IF c \in back THEN gen + 1 ELSE home[c]]
        /\ timers' = (IF armed > Limit THEN Limit ELSE armed) - Cardinality(lostNow)
        /\ refusedAt' = IF armed > Limit THEN "restore" ELSE refusedAt
  /\ up' = TRUE
  /\ gen' = gen + 1
  /\ UNCHANGED <<cell, awaiting, next, snap, compute, cutWhile, strayOut, oldCopy>>

Next ==
  \/ OpenCell \/ AwaitEnds \/ EndTopClean \/ EndTopLeaving \/ Release \/ Save \/ Stop \/ OldDies \/ Start
  \/ \E c \in Conts : AwaitCont(c) \/ Settle(c) \/ Resume(c) \/ Write(c) \/ Again(c) \/ End(c) \/ Tick(c) \/ Cut(c)

Spec == Init /\ [][Next]_vars /\ WF_vars(Start) /\ \A c \in Conts : WF_vars(Settle(c)) /\ WF_vars(Resume(c)) /\ WF_vars(End(c) \/ Cut(c))

\* ── Invariants ──

\* A cell's end never waits on a call it did not await at top level: an open cell is always running its top level.
CellEndsAtTopLevel == cell \in {"idle", "top"}

\* Never silently dropped: a live continuation lives in the running worker, or (while it is down) in the snapshot.
NeverDropped == \A c \in Conts : cs[c] \in Live => ((up /\ home[c] = gen) \/ (~up /\ snap[c]))

\* Never hung: a live continuation in the running worker waits only on a call that can still answer.
NeverHung == \A c \in Conts : (up /\ home[c] = gen /\ cs[c] = "waiting") => call[c] \in {"inflight", "settled"}

\* Every end that is not a plain end is by name: cut, lost and refused are named.
EndsByName == \A c \in Conts : cs[c] \in {"cut", "lost", "refused"} => named[c]

\* A continuation's end wakes its session exactly once; a live or refused one has not woken it.
WakesOnce == \A c \in Conts : wakes[c] = IF cs[c] \in Ended THEN 1 ELSE 0

\* No continuation runs in two runtimes at once across a restart.
OneRuntime == \A c \in Conts : ~(oldCopy[c] /\ up /\ home[c] = gen /\ cs[c] \in Live)

\* The compute bound counts running only: a cut is made while the continuation computes, never while it waits.
ComputeIsRunning == \A c \in Conts : cs[c] = "cut" => cutWhile[c] = "running"

\* The live bound is refused by name when work starts, never at a restore.
RefusedAtStart == refusedAt # "restore"

\* Within the bound: live continuations, and pending timers.
WithinBound == Cardinality(LiveSet) <= MaxLive /\ timers <= Limit

\* A continuation's output is its wake's, never the open cell's.
OutputOwned == ~strayOut

\* ── Liveness ──

\* Every continuation started ends, is cut or lost by name, unless restarts run out while it is down.
EveryContinuationEnds == \A c \in Conts : (cs[c] \in Live) ~> (cs[c] \notin Live \/ (~up /\ gen = MaxGen))
=============================================================================
