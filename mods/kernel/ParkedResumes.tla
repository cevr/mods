--------------------------- MODULE ParkedResumes ---------------------------
(*
 * One session's cell that runs on, and the workers that end under it (mods/kernel/CELL-OUTLIVES-TURN.md (d)): each end
 * parks it, each park has its own resume, and a parked cell always runs on or is told that it is lost.
 * CellOutlivesTurn.tla has a park and its resume as one step each; this model has a stop at every step between them.
 *
 * Steps, each atomic in the design:
 *   Stop        the host stops the worker, at any step of its start or after: a cell that runs in it is parked;
 *   Crash       the worker dies by itself: a cell a worker resumed and that did not move since is lost with it, any
 *               other is parked; one that dies before it resumed the cell could not be started;
 *   Take(p)     park p's resume has the session's turn (the permit a call holds too). Its park waits no longer: it is
 *               done. A worker is up: the parks waiting are given up. Else it starts a worker;
 *   Restore(p)  the worker it started resumes the cell;
 *   Finish(p)   its start is over: the parks that waited before it are given up, which is nothing for one resumed;
 *   Fail(p)     the worker went before that. Stopped by the host: the resume waits for the turn again. Else the worker
 *               could not be started, and the parks waiting are given up;
 *   Leave(p)    the resume is over, and gives the turn back.
 *
 * A give-up is of a park, not of the cell: one of an earlier park leaves a cell that was resumed, or parked again, be.
 *
 * Mutants, each breaking the invariant its configuration names: dropSecond (a park that comes while a resume is still
 * there gets none, as before), stopIsFailure (a worker the host stopped as it starts could not be started, as before),
 * staleGiveUp (a give-up is of the cell, whichever park it was for, as before).
 *
 * Check: bun scripts/spec.ts mods/kernel/ParkedResumes.tla
 *
 * @reads mods/kernel/model.ts mods/kernel/worker/workers.ts
 *)
EXTENDS Integers

CONSTANTS Mutant, MaxStops, MaxCrashes

VARIABLES up, why, cell, revived, count, parks, before, resume, stops, crashes, told

vars == <<up, why, cell, revived, count, parks, before, resume, stops, crashes, told>>

Parks == 1..(MaxStops + MaxCrashes)
Holding == {"starting", "resumed", "leaving"}
Free == \A p \in Parks : resume[p] \notin Holding

TypeOK ==
  /\ up \in BOOLEAN /\ why \in {"none", "stop", "crash"}
  /\ cell \in {"runs", "parked", "lost"} /\ revived \in BOOLEAN
  /\ count \in 0..(MaxStops + MaxCrashes) /\ parks \subseteq Parks /\ before \subseteq Parks
  /\ resume \in [Parks -> {"none", "queued", "done"} \cup Holding]
  /\ stops \in 0..MaxStops /\ crashes \in 0..MaxCrashes /\ told \in 0..2

Init ==
  /\ up = TRUE /\ why = "none" /\ cell = "runs" /\ revived = FALSE /\ count = 0
  /\ parks = {} /\ before = {} /\ resume = [p \in Parks |-> "none"]
  /\ stops = 0 /\ crashes = 0 /\ told = 0

Lose == cell' = "lost" /\ told' = IF told < 2 THEN told + 1 ELSE 2

\* The cell's worker ended: a new park, with a resume of its own.
Park ==
  LET p == count + 1
      minded == \E q \in Parks : resume[q] \in {"queued"} \cup Holding IN
  /\ count' = p /\ parks' = parks \cup {p} /\ cell' = "parked"
  /\ resume' = IF Mutant = "dropSecond" /\ minded THEN resume ELSE [resume EXCEPT ![p] = "queued"]
  /\ UNCHANGED told

Stop ==
  /\ up /\ stops < MaxStops
  /\ up' = FALSE /\ why' = "stop" /\ stops' = stops + 1
  /\ IF cell = "runs" THEN Park ELSE UNCHANGED <<count, parks, cell, resume, told>>
  /\ UNCHANGED <<revived, before, crashes>>

Crash ==
  /\ up /\ crashes < MaxCrashes
  /\ up' = FALSE /\ why' = "crash" /\ crashes' = crashes + 1
  /\ IF cell = "runs"
       THEN IF revived THEN Lose /\ UNCHANGED <<count, parks, resume>> ELSE Park
       ELSE UNCHANGED <<count, parks, cell, resume, told>>
  /\ UNCHANGED <<revived, before, stops>>

GiveUp(set) ==
  /\ parks' = parks \ set
  /\ IF cell = "parked" /\ (count \in set \/ (Mutant = "staleGiveUp" /\ set # {})) THEN Lose ELSE UNCHANGED <<cell, told>>

Take(p) ==
  /\ resume[p] = "queued" /\ Free
  /\ IF p \notin parks
       THEN resume' = [resume EXCEPT ![p] = "done"] /\ UNCHANGED <<up, why, cell, parks, before, told>>
       ELSE IF up
         THEN GiveUp(parks) /\ resume' = [resume EXCEPT ![p] = "leaving"] /\ UNCHANGED <<up, why, before>>
         ELSE /\ up' = TRUE /\ why' = "none" /\ before' = parks
              /\ resume' = [resume EXCEPT ![p] = "starting"] /\ UNCHANGED <<cell, parks, told>>
  /\ UNCHANGED <<revived, count, stops, crashes>>

Restore(p) ==
  /\ resume[p] = "starting" /\ up
  /\ cell' = (IF cell = "parked" THEN "runs" ELSE cell) /\ revived' = TRUE
  /\ resume' = [resume EXCEPT ![p] = "resumed"]
  /\ UNCHANGED <<up, why, count, parks, before, stops, crashes, told>>

\* Whether the worker is still up or not: its answer to the restore came before it went.
Finish(p) ==
  /\ resume[p] = "resumed"
  /\ GiveUp(before) /\ resume' = [resume EXCEPT ![p] = "leaving"]
  /\ UNCHANGED <<up, why, revived, count, before, stops, crashes>>

Fail(p) ==
  /\ resume[p] \in {"starting", "resumed"} /\ ~up
  /\ IF why = "stop" /\ Mutant # "stopIsFailure"
       THEN resume' = [resume EXCEPT ![p] = "queued"] /\ UNCHANGED <<cell, parks, told>>
       ELSE GiveUp(parks) /\ resume' = [resume EXCEPT ![p] = "leaving"]
  /\ UNCHANGED <<up, why, revived, count, before, stops, crashes>>

Leave(p) ==
  /\ resume[p] = "leaving" /\ resume' = [resume EXCEPT ![p] = "done"]
  /\ UNCHANGED <<up, why, cell, revived, count, parks, before, stops, crashes, told>>

Next == Stop \/ Crash \/ \E p \in Parks : Take(p) \/ Restore(p) \/ Finish(p) \/ Fail(p) \/ Leave(p)

Spec ==
  /\ Init /\ [][Next]_vars
  /\ \A p \in Parks : WF_vars(Take(p)) /\ WF_vars(Restore(p)) /\ WF_vars(Finish(p) \/ Fail(p)) /\ WF_vars(Leave(p))

\* A parked cell's own park has a resume that is still to come to it.
NeverStranded == cell = "parked" => count \in parks /\ \E p \in parks : resume[p] \in {"queued", "starting", "resumed"}
\* The host's own stop of a worker loses no cell.
StopLosesNone == crashes = 0 => cell # "lost"
OneWorker == \A p, q \in Parks : resume[p] \in Holding /\ resume[q] \in Holding => p = q
ToldOnce == told = (IF cell = "lost" THEN 1 ELSE 0)
ParkedEnds == (cell = "parked") ~> (cell # "parked")
=============================================================================
