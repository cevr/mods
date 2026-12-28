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
 *   - a routine call's success (a queue update, a message sent) that no cell waited on starts no turn: it is a notice,
 *     told at once, before its batch is whole (H13);
 *   - a turn that starts has every result settled before it;
 *   - calls lost with their server wake the session only while its work is open (`awaited`: the host says so); else their
 *     letter is a notice, told at the next turn (owner, 2026-12-28: an install starts no turn in an idle session);
 *   - nothing settled is left untold: whenever a letter is due, the session's timer is set (also after a restart).
 *
 * Steps:
 *   TurnEnd / OtherStart / OtherEnd  the turn that left the calls ends; another turn runs and ends;
 *   Settle(h, k)  call h ends (ok, fail, stop, or routine: a routine call's success nobody waited on): a running turn takes every untold result at once, else the timer is set;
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
 *   "routineWakes" - a routine success is told as any other is           -> NoRoutineWake
 *   "lossWakes"   - a restart wakes every idle session that lost a call   -> NoLossWake
 *   "lossQuiet"   - a restart wakes no session that lost a call, open or not -> OpenLossWakes
 *   "lateStart"   - a turn starts without what settled before it          -> StartKnows
 *   "noCap"       - no cap: a stuck call holds its batch's results forever -> NoStuck
 *
 * Check: bun scripts/spec.ts mods/wake/TurnBatch.tla
 *
 * @reads mods/wake/handle.ts mods/wake/registry.ts cmd/wake/server.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANT Mutant

VARIABLES st, told, late, busy, ended, capPassed, capSent, lateCapSent, wakes, armed, up, badCap, badWake, badStart, awaited, badLoss

vars == <<st, told, late, busy, ended, capPassed, capSent, lateCapSent, wakes, armed, up, badCap, badWake, badStart, awaited, badLoss>>

H == {1, 2}
Kinds == {"ok", "fail", "stop", "routine"}
MaxWakes == 3

\* Done for its batch: anything but open (the failOpen mutant: only a success or a loss).
Done(h) == st[h] # "open"
DoneM(h) == IF Mutant = "failOpen" THEN st[h] \in {"ok", "lost", "routine"} ELSE Done(h)
\* A result to tell: a stopped call is named, not told.
Result(h) == st[h] \in {"ok", "fail", "lost", "routine"}
Untold == {h \in H : Result(h) /\ told[h] = 0}

\* Routine successes not told yet: due at once, whatever their batch.
Riding == {h \in Untold : st[h] = "routine"}

First == {h \in H : ~late[h]}
Late == {h \in H : late[h]}

\* A batch whose letter is due: it has untold results and is whole.
WholeDue(G, done(_)) == G \cap Untold # {} /\ \A h \in G : done(h)
CapRule(done(_)) == ended /\ capPassed /\ ~capSent /\ \E h \in First : ~done(h)
CapDue(done(_)) == Mutant # "noCap" /\ CapRule(done)
LateCapDue(done(_)) == Mutant = "repeatCap" /\ capSent /\ capPassed /\ ~lateCapSent /\ \E h \in Late : ~done(h)

DueTrue == WholeDue(First, Done) \/ WholeDue(Late, Done) \/ CapRule(Done) \/ Riding # {}
DueM ==
  IF Mutant = "early" THEN Untold # {} \/ CapDue(DoneM)
  ELSE WholeDue(First, DoneM) \/ WholeDue(Late, DoneM) \/ CapDue(DoneM) \/ LateCapDue(DoneM) \/ Riding # {}
\* A cap still ahead: the timer sleeps for it.
FutureM == Mutant # "noCap" /\ ended /\ ~capPassed /\ ~capSent /\ \E h \in First : ~DoneM(h)

TypeOK ==
  /\ st \in [H -> {"open", "ok", "fail", "stop", "lost", "routine"}]
  /\ told \in [H -> 0..2]
  /\ late \in [H -> BOOLEAN]
  /\ busy \in BOOLEAN /\ ended \in BOOLEAN /\ capPassed \in BOOLEAN /\ capSent \in BOOLEAN /\ lateCapSent \in BOOLEAN
  /\ wakes \in 0..MaxWakes
  /\ armed \in BOOLEAN /\ up \in BOOLEAN /\ badCap \in BOOLEAN /\ badWake \in BOOLEAN /\ badStart \in BOOLEAN
  /\ awaited \in BOOLEAN /\ badLoss \in {"no", "woke", "unwoken"}

Init ==
  /\ st = [h \in H |-> "open"]
  /\ told = [h \in H |-> 0]
  /\ late = [h \in H |-> FALSE]
  /\ busy = TRUE /\ ended = FALSE /\ capPassed = FALSE /\ capSent = FALSE /\ lateCapSent = FALSE
  /\ wakes = 0 /\ armed = FALSE /\ up = TRUE /\ badCap = FALSE /\ badWake = FALSE /\ badStart = FALSE
  /\ awaited \in BOOLEAN /\ badLoss = "no"

TurnEnd ==
  /\ up /\ busy /\ ~ended
  /\ busy' = FALSE /\ ended' = TRUE /\ armed' = TRUE
  /\ UNCHANGED <<st, told, late, capPassed, capSent, lateCapSent, wakes, up, badCap, badWake, badStart, awaited, badLoss>>

OtherStart ==
  /\ up /\ ~busy /\ ended
  /\ busy' = TRUE
  \* The turn takes what settled before it, before its first request.
  /\ told' = IF Mutant = "lateStart" THEN told ELSE [h \in H |-> IF h \in Untold THEN told[h] + 1 ELSE told[h]]
  /\ badStart' = (badStart \/ \E h \in H : Result(h) /\ told'[h] = 0)
  /\ UNCHANGED <<st, late, ended, capPassed, capSent, lateCapSent, wakes, armed, up, badCap, badWake, awaited, badLoss>>

OtherEnd ==
  /\ up /\ busy /\ ended
  /\ busy' = FALSE /\ armed' = TRUE
  \* It may be a new task, or the subagent's report to its parent.
  /\ awaited' \in BOOLEAN
  /\ UNCHANGED <<st, told, late, ended, capPassed, capSent, lateCapSent, wakes, up, badCap, badWake, badStart, badLoss>>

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
  /\ UNCHANGED <<late, busy, ended, capPassed, capSent, lateCapSent, up, badCap, badWake, badStart, awaited, badLoss>>

CapPass ==
  /\ ended /\ ~capPassed
  /\ capPassed' = TRUE
  /\ UNCHANGED <<st, told, late, busy, ended, capSent, lateCapSent, wakes, armed, up, badCap, badWake, badStart, awaited, badLoss>>

Fire ==
  /\ up /\ armed /\ DueM /\ wakes < MaxWakes
  /\ LET cap == CapDue(DoneM)
         lateCap == LateCapDue(DoneM)
         taken == IF busy \/ Mutant = "early" THEN Untold
                  ELSE (IF WholeDue(First, DoneM) \/ cap THEN First \cap Untold ELSE {})
                       \cup (IF WholeDue(Late, DoneM) THEN Late \cap Untold ELSE {})
                       \cup Riding
         again == IF Mutant = "retell" THEN {h \in H : told[h] = 1 /\ Result(h)} ELSE {}
         quietLoss == Mutant = "lossQuiet" \/ (Mutant # "lossWakes" /\ ~awaited)
         \* What starts no turn: a routine success, and a loss nobody waits on.
         quiet(h) == (st[h] = "routine" /\ Mutant # "routineWakes") \/ (st[h] = "lost" /\ quietLoss)
         \* A letter of those alone, naming no call still running, is a notice.
         notice == ~cap /\ ~lateCap /\ \A h \in taken \cup again : quiet(h)
         \* Its only news is a loss.
         loss == ~busy /\ ~cap /\ ~lateCap /\ taken # {} /\ again = {} /\ \A h \in taken : st[h] = "lost"
     IN /\ told' = Tell(taken \cup again)
        /\ badWake' = (badWake \/ (~busy /\ ~notice /\ ~cap /\ ~lateCap /\ \A h \in taken \cup again : st[h] = "routine"))
        /\ badLoss' = CASE loss /\ ~awaited /\ ~notice -> "woke"
                       [] loss /\ awaited /\ notice -> "unwoken"
                       [] OTHER -> badLoss
        /\ late' = IF cap THEN [h \in H |-> late[h] \/ ~DoneM(h)] ELSE late
        /\ capSent' = (capSent \/ cap)
        /\ lateCapSent' = (lateCapSent \/ lateCap)
        /\ badCap' = (badCap \/ (cap /\ \A h \in First : Done(h)))
        /\ wakes' = IF busy \/ notice THEN wakes ELSE wakes + 1
  /\ armed' = TRUE
  /\ UNCHANGED <<st, busy, ended, capPassed, up, badStart, awaited>>

Disarm ==
  /\ armed /\ ~DueM /\ ~FutureM
  /\ armed' = FALSE
  /\ UNCHANGED <<st, told, late, busy, ended, capPassed, capSent, lateCapSent, wakes, up, badCap, badWake, badStart, awaited, badLoss>>

\* The server goes: its open calls are lost (done), its timers and running turn with it.
Crash ==
  /\ up
  /\ up' = FALSE /\ armed' = FALSE /\ busy' = FALSE /\ ended' = TRUE
  /\ st' = [h \in H |-> IF st[h] = "open" THEN "lost" ELSE st[h]]
  /\ UNCHANGED <<told, late, capPassed, capSent, lateCapSent, wakes, badCap, badWake, badStart, awaited, badLoss>>

Start ==
  /\ ~up
  /\ up' = TRUE /\ armed' = (Mutant # "restartDrop")
  /\ UNCHANGED <<st, told, late, busy, ended, capPassed, capSent, lateCapSent, wakes, badCap, badWake, badStart, awaited, badLoss>>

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
\* A routine success nobody waited on starts no turn.
NoRoutineWake == ~badWake
\* A turn that starts has every result settled before it.
StartKnows == ~badStart
\* What a restart lost wakes no idle session nobody waits on.
NoLossWake == badLoss # "woke"
\* What a restart lost wakes an idle session whose work is open.
OpenLossWakes == badLoss # "unwoken"
=============================================================================
