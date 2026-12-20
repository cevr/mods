------------------------------ MODULE TurnBatch ------------------------------
(*
 * The calls one turn's cells leave running are one batch (owner, 2026-12-20: "notified only once all those handles
 * are settled"). Two calls of one turn; settles (succeeded, failed, stopped), the turn's end, other turns, the
 * cap's time, a server crash and start interleave in any order.
 *
 * The promise (mods/wake/handle.ts H12):
 *   - an idle session is woken once for the batch, when its last call is done (failed and stopped count);
 *   - at the cap after the turn's end, a batch still running is told once (the cap letter), and the calls it named
 *     still running wake the session once more, when the last of them is done: at most two wakes a batch;
 *   - a turn that runs meanwhile takes what settled so far, and nothing is told twice;
 *   - nothing settled is left untold: whenever a letter is due, the session's timer is set (also after a restart).
 *
 * Steps:
 *   TurnEnd / OtherStart / OtherEnd  the turn that left the calls ends; another turn runs and ends;
 *   Settle(h, k)  call h ends (ok, fail, stop): a running turn takes every untold result at once, else the timer is set;
 *   CapPass       the cap's time after the turn's end passes;
 *   Fire          the timer claims what is due: a whole batch, or the cap letter (naming the open calls "late");
 *   Disarm        the timer ends: nothing due and no cap ahead;
 *   Crash / Start the server goes (its open calls are lost, which counts as done) and starts again.
 *
 * Mutant modes, one per rule:
 *   "none"        - the design
 *   "perHandle"   - each settle of an idle session wakes it              -> WakeBound
 *   "early"       - the timer claims what settled before the batch is whole -> WakeBound
 *   "failOpen"    - a failed or stopped call does not count as done      -> NoNeedlessCap, NoStuck
 *   "repeatCap"   - the late calls get a cap letter of their own         -> WakeBound
 *   "retell"      - a batch's letter tells again what a turn already took -> NoRepeat
 *   "restartDrop" - a start does not set the timers of what was owed     -> NoStuck
 *   "noCap"       - no cap: a stuck call holds its batch's results forever -> NoStuck
 *
 * Check: bun scripts/spec.ts mods/wake/TurnBatch.tla
 *
 * @reads mods/wake/handle.ts mods/wake/registry.ts cmd/wake/server.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANT Mutant

VARIABLES st, told, late, busy, ended, capPassed, capSent, lateCapSent, wakes, armed, up, badCap

vars == <<st, told, late, busy, ended, capPassed, capSent, lateCapSent, wakes, armed, up, badCap>>

H == {1, 2}
Kinds == {"ok", "fail", "stop"}
MaxWakes == 3

\* Done for its batch: anything but open (the failOpen mutant: only a success or a loss).
Done(h) == st[h] # "open"
DoneM(h) == IF Mutant = "failOpen" THEN st[h] \in {"ok", "lost"} ELSE Done(h)
\* A result to tell: a stopped call is named, not told.
Result(h) == st[h] \in {"ok", "fail", "lost"}
Untold == {h \in H : Result(h) /\ told[h] = 0}

First == {h \in H : ~late[h]}
Late == {h \in H : late[h]}

\* A batch whose letter is due: it has untold results and is whole.
WholeDue(G, done(_)) == G \cap Untold # {} /\ \A h \in G : done(h)
CapRule(done(_)) == ended /\ capPassed /\ ~capSent /\ \E h \in First : ~done(h)
CapDue(done(_)) == Mutant # "noCap" /\ CapRule(done)
LateCapDue(done(_)) == Mutant = "repeatCap" /\ capSent /\ capPassed /\ ~lateCapSent /\ \E h \in Late : ~done(h)

DueTrue == WholeDue(First, Done) \/ WholeDue(Late, Done) \/ CapRule(Done)
DueM ==
  IF Mutant = "early" THEN Untold # {} \/ CapDue(DoneM)
  ELSE WholeDue(First, DoneM) \/ WholeDue(Late, DoneM) \/ CapDue(DoneM) \/ LateCapDue(DoneM)
\* A cap still ahead: the timer sleeps for it.
FutureM == Mutant # "noCap" /\ ended /\ ~capPassed /\ ~capSent /\ \E h \in First : ~DoneM(h)

TypeOK ==
  /\ st \in [H -> {"open", "ok", "fail", "stop", "lost"}]
  /\ told \in [H -> 0..2]
  /\ late \in [H -> BOOLEAN]
  /\ busy \in BOOLEAN /\ ended \in BOOLEAN /\ capPassed \in BOOLEAN /\ capSent \in BOOLEAN /\ lateCapSent \in BOOLEAN
  /\ wakes \in 0..MaxWakes
  /\ armed \in BOOLEAN /\ up \in BOOLEAN /\ badCap \in BOOLEAN

Init ==
  /\ st = [h \in H |-> "open"]
  /\ told = [h \in H |-> 0]
  /\ late = [h \in H |-> FALSE]
  /\ busy = TRUE /\ ended = FALSE /\ capPassed = FALSE /\ capSent = FALSE /\ lateCapSent = FALSE
  /\ wakes = 0 /\ armed = FALSE /\ up = TRUE /\ badCap = FALSE

TurnEnd ==
  /\ up /\ busy /\ ~ended
  /\ busy' = FALSE /\ ended' = TRUE /\ armed' = TRUE
  /\ UNCHANGED <<st, told, late, capPassed, capSent, lateCapSent, wakes, up, badCap>>

OtherStart ==
  /\ up /\ ~busy /\ ended
  /\ busy' = TRUE
  /\ UNCHANGED <<st, told, late, ended, capPassed, capSent, lateCapSent, wakes, armed, up, badCap>>

OtherEnd ==
  /\ up /\ busy /\ ended
  /\ busy' = FALSE /\ armed' = TRUE
  /\ UNCHANGED <<st, told, late, ended, capPassed, capSent, lateCapSent, wakes, up, badCap>>

\* Every untold result, told once more (the retell mutant may name one already told).
Tell(S) == [h \in H |-> IF h \in S THEN told[h] + 1 ELSE told[h]]

Settle(h, k) ==
  /\ up /\ st[h] = "open"
  /\ st' = [st EXCEPT ![h] = k]
  /\ LET untold == {g \in H : (g = h /\ k # "stop") \/ g \in Untold} IN
       IF busy THEN told' = Tell(untold) /\ wakes' = wakes /\ armed' = armed
       ELSE IF Mutant = "perHandle" /\ k # "stop" /\ wakes < MaxWakes
         THEN told' = Tell(untold) /\ wakes' = wakes + 1 /\ armed' = TRUE
         ELSE told' = told /\ wakes' = wakes /\ armed' = TRUE
  /\ UNCHANGED <<late, busy, ended, capPassed, capSent, lateCapSent, up, badCap>>

CapPass ==
  /\ ended /\ ~capPassed
  /\ capPassed' = TRUE
  /\ UNCHANGED <<st, told, late, busy, ended, capSent, lateCapSent, wakes, armed, up, badCap>>

Fire ==
  /\ up /\ armed /\ DueM /\ wakes < MaxWakes
  /\ LET cap == CapDue(DoneM)
         lateCap == LateCapDue(DoneM)
         taken == IF busy \/ Mutant = "early" THEN Untold
                  ELSE (IF WholeDue(First, DoneM) \/ cap THEN First \cap Untold ELSE {})
                       \cup (IF WholeDue(Late, DoneM) THEN Late \cap Untold ELSE {})
         again == IF Mutant = "retell" THEN {h \in H : told[h] = 1 /\ Result(h)} ELSE {}
     IN /\ told' = Tell(taken \cup again)
        /\ late' = IF cap THEN [h \in H |-> late[h] \/ ~DoneM(h)] ELSE late
        /\ capSent' = (capSent \/ cap)
        /\ lateCapSent' = (lateCapSent \/ lateCap)
        /\ badCap' = (badCap \/ (cap /\ \A h \in First : Done(h)))
        /\ wakes' = IF busy THEN wakes ELSE wakes + 1
  /\ armed' = TRUE
  /\ UNCHANGED <<st, busy, ended, capPassed, up>>

Disarm ==
  /\ armed /\ ~DueM /\ ~FutureM
  /\ armed' = FALSE
  /\ UNCHANGED <<st, told, late, busy, ended, capPassed, capSent, lateCapSent, wakes, up, badCap>>

\* The server goes: its open calls are lost (done), its timers and running turn with it.
Crash ==
  /\ up
  /\ up' = FALSE /\ armed' = FALSE /\ busy' = FALSE /\ ended' = TRUE
  /\ st' = [h \in H |-> IF st[h] = "open" THEN "lost" ELSE st[h]]
  /\ UNCHANGED <<told, late, capPassed, capSent, lateCapSent, wakes, badCap>>

Start ==
  /\ ~up
  /\ up' = TRUE /\ armed' = (Mutant # "restartDrop")
  /\ UNCHANGED <<st, told, late, busy, ended, capPassed, capSent, lateCapSent, wakes, badCap>>

Next ==
  \/ TurnEnd \/ OtherStart \/ OtherEnd \/ CapPass \/ Fire \/ Disarm \/ Crash \/ Start
  \/ \E h \in H, k \in Kinds : Settle(h, k)

Spec == Init /\ [][Next]_vars

\* An idle session is woken once a batch; twice only when the cap letter went.
WakeBound == wakes <= IF capSent THEN 2 ELSE 1
\* Nothing is told twice.
NoRepeat == \A h \in H : told[h] <= 1
\* Whenever a letter is due, the timer is set.
NoStuck == (up /\ DueTrue) => armed
\* A cap letter goes only for a batch with a call truly still running.
NoNeedlessCap == ~badCap
=============================================================================
