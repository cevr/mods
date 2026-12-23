-------------------------- MODULE CellOutlivesTurn --------------------------
(*
 * A cell that outlives its turn (mods/kernel/CELL-OUTLIVES-TURN.md): at the waiting bound the turn ends and the cell
 * runs on to its last line. A cell is Lines top-level lines; a line starts (its effects happen, its call is made), then
 * waits for its call. CellContinuation.tla models the work a cell left unawaited and keeps a resumed continuation where
 * it stood; this model keeps WHERE each cell stands, so it sees a line run twice and a line said unrun that ran.
 *
 * Steps, each atomic in the design:
 *   Open        a call of the kernel tool starts a cell, one open at a time;
 *   StartLine   the cell starts its next line: for a cell that outlived its turn its row says so first (write ahead);
 *   Compute     the line computes, on the cell's one compute clock; Spent: the clock is used up, the cell is cut;
 *   Settle      the host answers a call, whether or not the worker is up;
 *   Resume      the answer reaches the cell;
 *   Bound       the open cell's wait is used up: the turn ends, the cell runs on with one row. With MaxLive running it
 *               is cut instead, by name in the answer, and its call runs on as a handle of its own;
 *   End         the last line ended: in the turn the answer has it, after it one wake has it and the row goes;
 *   Save        the bindings are stored, each running cell with where it stands;
 *   Crash       the worker stops, planned or not. A cell that stands where it was saved is parked; any other is lost;
 *   TellLost    a lost cell is told once its call answered: the lines not run, and the call's result;
 *   Restart     a new worker: each parked cell runs on from where it stands;
 *   ServerDown  the server stops: its calls and saved places go with it, the rows stay;
 *   ServerUp    the next server tells each row it finds lost, once, by the line the row holds;
 *   Idle        the worker of an idle session stops, when no cell runs in it;
 *   Stop        the owner's stop, or a cancel: the cell runs no further line and nobody is woken.
 *
 * Engine: psychoscript parks a cell in a save. Bun cannot: every stop of its worker loses each running cell, and
 * compute that is spent ends the worker.
 *
 * Mutants, each breaking the invariant its configuration names:
 *   hold (the turn waits for the cell), cutAtBound (main today), callHandle (the call is a handle too), freshClock (the
 *   compute clock starts again at the bound), ownCopy (a running cell writes to a copy of the bindings), silentCrash (a
 *   crash tells nothing), resumeStale (main today: a cell resumes from an older save), reviveEnded (an ended cell the
 *   save still holds runs again), lateLine (the row keeps the line of the bound), keepRow (main today: the row stays
 *   after the end), stopIgnored (a stopped cell starts another line), idleKills (main today: the idle stop takes a
 *   running cell), openCallsOnly (a call is served only while a cell is open: psychoscript served a handle's method so
 *   until 2026-12-23, so a cell past its turn failed at the first one). On Bun: replayLost (a lost cell runs again from its first line), computeKillSilent (the kill that
 *   ends a spinning cell loses the others unsaid).
 *
 * Check: bun scripts/spec.ts mods/kernel/CellOutlivesTurn.tla
 *
 * @reads mods/kernel/worker/psycho.ts mods/kernel/worker/workers.ts mods/kernel/model.ts mods/wake/handle.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS Mutant, Engine, Cells, Lines, MaxLive, ComputeMax, MaxCrash, MaxDown

VARIABLES up, server, st, pc, call, ran, saved, row, rows, handles, told, unrun, clock, used, cutFull, held, shared, last, crashes, downs

vars == <<up, server, st, pc, call, ran, saved, row, rows, handles, told, unrun, clock, used, cutFull, held, shared, last, crashes, downs>>

\* Bun cannot save a running cell, and only the end of its worker stops code that never waits.
CanPark == Engine = "psychoscript"
NoSave == <<-1, FALSE>>
Running == {"live", "parked", "losing"}
Out == {c \in Cells : st[c] \in Running}
OpenCells == {c \in Cells : st[c] = "open"}
After(n) == {l \in 1..Lines : l > n}
Place(c) == <<pc[c], call[c] # "none">>
\* One more, counted to two: enough to see a second.
Twice(n) == IF n < 2 THEN n + 1 ELSE 2
Current(c) == saved[c] = Place(c)

TypeOK ==
  /\ up \in BOOLEAN /\ server \in BOOLEAN /\ held \in BOOLEAN
  /\ st \in [Cells -> {"none", "open", "live", "parked", "losing", "answered", "done", "cut", "lost", "stopped", "idled"}]
  /\ pc \in [Cells -> 0..Lines]
  /\ call \in [Cells -> {"none", "inflight", "settled", "dead", "refused"}]
  /\ ran \in [Cells -> [1..Lines -> 0..2]]
  /\ row \in [Cells -> 0..Lines]
  /\ rows \in SUBSET Cells /\ handles \in SUBSET Cells
  /\ told \in [Cells -> 0..2]
  /\ unrun \in [Cells -> SUBSET (1..Lines)]
  /\ clock \in [Cells -> 0..ComputeMax] /\ used \in [Cells -> 0..(2 * ComputeMax)]
  /\ crashes \in 0..MaxCrash /\ downs \in 0..MaxDown

Init ==
  /\ up = TRUE /\ server = TRUE /\ held = FALSE
  /\ st = [c \in Cells |-> "none"]
  /\ pc = [c \in Cells |-> 0]
  /\ call = [c \in Cells |-> "none"]
  /\ ran = [c \in Cells |-> [l \in 1..Lines |-> 0]]
  /\ saved = [c \in Cells |-> NoSave]
  /\ row = [c \in Cells |-> 0]
  /\ rows = {} /\ handles = {}
  /\ told = [c \in Cells |-> 0]
  /\ unrun = [c \in Cells |-> {}]
  /\ clock = [c \in Cells |-> 0]
  /\ used = [c \in Cells |-> 0]
  /\ cutFull = [c \in Cells |-> TRUE]
  /\ shared = <<0, 0>> /\ last = <<0, 0>>
  /\ crashes = 0 /\ downs = 0

Open(c) ==
  /\ up /\ OpenCells = {} /\ st[c] = "none"
  /\ \A d \in Cells : d < c => st[d] # "none"
  /\ st' = [st EXCEPT ![c] = "open"]
  /\ UNCHANGED <<up, server, pc, call, ran, saved, row, rows, handles, told, unrun, clock, used, cutFull, held, shared, last, crashes, downs>>

StartLine(c) ==
  /\ up /\ call[c] = "none" /\ pc[c] < Lines
  /\ st[c] \in {"open", "live"} \/ (Mutant = "stopIgnored" /\ st[c] = "stopped")
  /\ LET l == pc[c] + 1 IN
     /\ pc' = [pc EXCEPT ![c] = l]
     /\ ran' = [ran EXCEPT ![c][l] = IF ran[c][l] < 2 THEN ran[c][l] + 1 ELSE 2]
     /\ row' = [row EXCEPT ![c] = IF st[c] = "live" /\ Mutant # "lateLine" THEN l ELSE row[c]]
     /\ last' = <<c, l>>
     /\ shared' = IF Mutant = "ownCopy" /\ st[c] = "live" THEN shared ELSE <<c, l>>
  /\ call' = [call EXCEPT ![c] = IF Mutant = "openCallsOnly" /\ OpenCells = {} THEN "refused" ELSE "inflight"]
  /\ UNCHANGED <<up, server, st, saved, rows, handles, told, unrun, clock, used, cutFull, held, crashes, downs>>

Compute(c) ==
  /\ up /\ st[c] \in {"open", "live"} /\ call[c] = "none" /\ pc[c] > 0 /\ clock[c] < ComputeMax
  /\ clock' = [clock EXCEPT ![c] = clock[c] + 1]
  /\ used' = [used EXCEPT ![c] = used[c] + 1]
  /\ saved' = [saved EXCEPT ![c] = IF st[c] = "live" THEN NoSave ELSE saved[c]]
  /\ UNCHANGED <<up, server, st, pc, call, ran, row, rows, handles, told, unrun, cutFull, held, shared, last, crashes, downs>>

Spent(c) ==
  /\ up /\ st[c] \in {"open", "live"} /\ call[c] = "none" /\ clock[c] = ComputeMax /\ pc[c] < Lines
  /\ up' = CanPark
  /\ LET others == IF CanPark THEN {} ELSE {d \in Cells : d # c /\ st[d] \in {"open", "live"}}
         after(d) == IF st[d] = "open" THEN "answered" ELSE IF Mutant = "computeKillSilent" THEN "lost" ELSE "losing"
     IN /\ st' = [d \in Cells |-> IF d = c THEN "cut" ELSE IF d \in others THEN after(d) ELSE st[d]]
        /\ rows' = IF Mutant = "keepRow" THEN rows ELSE {d \in rows : st'[d] \in Running}
  /\ told' = [told EXCEPT ![c] = IF st[c] = "live" THEN Twice(told[c]) ELSE told[c]]
  /\ unrun' = [unrun EXCEPT ![c] = After(pc[c])]
  /\ UNCHANGED <<server, pc, call, ran, saved, row, handles, clock, used, cutFull, held, shared, last, crashes, downs>>

Settle(c) ==
  /\ server /\ call[c] = "inflight"
  /\ call' = [call EXCEPT ![c] = "settled"]
  /\ UNCHANGED <<up, server, st, pc, ran, saved, row, rows, handles, told, unrun, clock, used, cutFull, held, shared, last, crashes, downs>>

Resume(c) ==
  /\ up /\ call[c] = "settled" /\ st[c] \in {"open", "live"}
  /\ call' = [call EXCEPT ![c] = "none"]
  /\ UNCHANGED <<up, server, st, pc, ran, saved, row, rows, handles, told, unrun, clock, used, cutFull, held, shared, last, crashes, downs>>

Bound(c) ==
  /\ up /\ st[c] = "open" /\ call[c] = "inflight"
  /\ IF Mutant = "hold"
     THEN held' = TRUE /\ UNCHANGED <<st, row, rows, handles, unrun, clock, cutFull>>
     ELSE
       /\ held' = held
       /\ IF Mutant # "cutAtBound" /\ Cardinality(Out) < MaxLive
          THEN /\ st' = [st EXCEPT ![c] = "live"]
               /\ rows' = rows \cup {c}
               /\ row' = [row EXCEPT ![c] = pc[c]]
               /\ handles' = IF Mutant = "callHandle" THEN handles \cup {c} ELSE handles
               /\ clock' = [clock EXCEPT ![c] = IF Mutant = "freshClock" THEN 0 ELSE clock[c]]
               /\ UNCHANGED <<unrun, cutFull>>
          ELSE /\ st' = [st EXCEPT ![c] = "cut"]
               /\ unrun' = [unrun EXCEPT ![c] = After(pc[c])]
               /\ handles' = handles \cup {c}
               /\ cutFull' = [cutFull EXCEPT ![c] = Cardinality(Out) >= MaxLive]
               /\ UNCHANGED <<row, rows, clock>>
  /\ UNCHANGED <<up, server, pc, call, ran, saved, told, used, shared, last, crashes, downs>>

End(c) ==
  /\ up /\ st[c] \in {"open", "live"} /\ pc[c] = Lines /\ call[c] = "none"
  /\ st' = [st EXCEPT ![c] = IF st[c] = "open" THEN "answered" ELSE "done"]
  /\ told' = [told EXCEPT ![c] = IF st[c] = "live" THEN Twice(told[c]) ELSE told[c]]
  /\ rows' = IF Mutant = "keepRow" THEN rows ELSE rows \ {c}
  /\ UNCHANGED <<up, server, pc, call, ran, saved, row, handles, unrun, clock, used, cutFull, held, shared, last, crashes, downs>>

Save ==
  /\ up /\ OpenCells = {}
  /\ saved' = [c \in Cells |-> IF st[c] = "live" THEN Place(c) ELSE NoSave]
  /\ UNCHANGED <<up, server, st, pc, call, ran, row, rows, handles, told, unrun, clock, used, cutFull, held, shared, last, crashes, downs>>

\* The open cell's own answer says it was lost with its worker.
Crash ==
  /\ up /\ crashes < MaxCrash
  /\ up' = FALSE /\ crashes' = crashes + 1
  /\ LET keeps(c) == (CanPark /\ (Current(c) \/ (Mutant = "resumeStale" /\ saved[c] # NoSave))) \/ Mutant = "replayLost"
     IN st' = [c \in Cells |->
          CASE st[c] = "open" -> "answered"
            [] st[c] = "live" /\ keeps(c) -> "parked"
            [] st[c] = "live" /\ ~keeps(c) -> (IF Mutant = "silentCrash" THEN "lost" ELSE "losing")
            [] OTHER -> st[c]]
  /\ rows' = IF Mutant = "silentCrash" THEN {c \in rows : st'[c] \in Running} ELSE rows
  /\ UNCHANGED <<server, pc, call, ran, saved, row, handles, told, unrun, clock, used, cutFull, held, shared, last, downs>>

\* The session made no call for its idle time: its worker stops, never while a cell runs in it.
Idle ==
  /\ up /\ OpenCells = {} /\ (Out = {} \/ Mutant = "idleKills")
  /\ up' = FALSE
  /\ st' = [c \in Cells |-> IF st[c] = "live" THEN "idled" ELSE st[c]]
  /\ rows' = {c \in rows : st'[c] \in Running}
  /\ UNCHANGED <<server, pc, call, ran, saved, row, handles, told, unrun, clock, used, cutFull, held, shared, last, crashes, downs>>

TellLost(c) ==
  /\ server /\ st[c] = "losing" /\ call[c] # "inflight"
  /\ st' = [st EXCEPT ![c] = "lost"]
  /\ told' = [told EXCEPT ![c] = Twice(told[c])]
  /\ unrun' = [unrun EXCEPT ![c] = After(pc[c])]
  /\ rows' = rows \ {c}
  /\ UNCHANGED <<up, server, pc, call, ran, saved, row, handles, clock, used, cutFull, held, shared, last, crashes, downs>>

Restart ==
  /\ server /\ ~up /\ up' = TRUE
  /\ LET again == {c \in Cells : st[c] = "parked" \/ (Mutant = "reviveEnded" /\ st[c] = "done" /\ saved[c] # NoSave)}
         first == {c \in again : Mutant = "replayLost" /\ st[c] = "parked"}
         stale == {c \in again : st[c] = "parked" /\ ~Current(c)}
     IN /\ st' = [c \in Cells |-> IF c \in again THEN "live" ELSE st[c]]
        /\ rows' = rows \cup again
        /\ pc' = [c \in Cells |-> IF c \in first THEN 0 ELSE IF c \in stale THEN saved[c][1] ELSE pc[c]]
        /\ call' = [c \in Cells |-> IF c \in first THEN "none" ELSE IF c \in stale THEN (IF saved[c][2] THEN "settled" ELSE "none") ELSE call[c]]
  /\ UNCHANGED <<server, ran, saved, row, handles, told, unrun, clock, used, cutFull, held, shared, last, crashes, downs>>

ServerDown ==
  /\ server /\ downs < MaxDown
  /\ server' = FALSE /\ up' = FALSE /\ downs' = downs + 1
  /\ call' = [c \in Cells |-> IF call[c] = "inflight" THEN "dead" ELSE call[c]]
  /\ saved' = [c \in Cells |-> NoSave]
  /\ st' = [c \in Cells |-> IF st[c] = "open" THEN "answered" ELSE st[c]]
  /\ handles' = {}
  /\ UNCHANGED <<pc, ran, row, rows, told, unrun, clock, used, cutFull, held, shared, last, crashes>>

ServerUp ==
  /\ ~server /\ server' = TRUE /\ up' = TRUE
  /\ LET gone == {c \in rows : st[c] \in Running} IN
     /\ st' = [c \in Cells |-> IF c \in gone THEN "lost" ELSE st[c]]
     /\ told' = [c \in Cells |-> IF c \in gone THEN Twice(told[c]) ELSE told[c]]
     /\ unrun' = [c \in Cells |-> IF c \in gone THEN After(row[c]) ELSE unrun[c]]
     /\ rows' = rows \ gone
  /\ UNCHANGED <<pc, call, ran, saved, row, handles, clock, used, cutFull, held, shared, last, crashes, downs>>

Stop(c) ==
  /\ server /\ st[c] \in Running
  /\ st' = [st EXCEPT ![c] = "stopped"]
  /\ unrun' = [unrun EXCEPT ![c] = After(pc[c])]
  /\ rows' = rows \ {c}
  /\ UNCHANGED <<up, server, pc, call, ran, saved, row, handles, told, clock, used, cutFull, held, shared, last, crashes, downs>>

Next ==
  \/ Save \/ Crash \/ Idle \/ Restart \/ ServerDown \/ ServerUp
  \/ \E c \in Cells : Open(c) \/ StartLine(c) \/ Compute(c) \/ Spent(c) \/ Settle(c) \/ Resume(c) \/ Bound(c) \/ End(c) \/ TellLost(c) \/ Stop(c)

Spec == Init /\ [][Next]_vars

\* The owner's turn is given back at the bound, whatever the cell waits on.
TurnFree == ~held
\* The bound itself never costs a cell its lines, unless MaxLive cells already run.
CodeAfterRuns == \A c \in Cells : cutFull[c]
\* A cell that runs on is one thing to track: the call it waits on is no handle of its own.
NoCallHandle == \A c \in handles : st[c] = "cut"
\* A call is its cell's, whichever cell made what it is called on: a cell that runs has each of its calls served.
CallsServed == \A c \in Cells : st[c] \in {"open", "live"} => call[c] # "refused"
\* A cell has one compute limit, its turn's and its later compute together.
OneClock == \A c \in Cells : used[c] <= ComputeMax
\* What a cell writes is what every other cell reads, in the order the lines ran.
BindingsConsistent == shared = last
\* A cell that outlived its turn and is over was told; one not told yet still has its row.
NeverDropped == \A c \in Cells : /\ (st[c] \in {"done", "lost"} => told[c] >= 1)
                                 /\ (st[c] \in Running => c \in rows)
WakesOnce == \A c \in Cells : told[c] <= 1
\* No line runs twice, across every restart.
NothingTwice == \A c \in Cells : \A l \in 1..Lines : ran[c][l] <= 1
\* The lines a letter or an answer says did not run are exactly those that did not.
UnrunTrue == \A c \in Cells : (st[c] \in {"cut", "stopped"} \/ (st[c] = "lost" /\ told[c] > 0)) => unrun[c] = {l \in 1..Lines : ran[c][l] = 0}
\* An idle session's worker stops only when no cell runs in it.
IdleSpares == \A c \in Cells : st[c] # "idled"
\* One row for each running cell, none after it ends.
RowsAreLive == rows = Out
=============================================================================
