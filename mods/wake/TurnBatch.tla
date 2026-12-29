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
 *   - the turn the host starts, or resumes, over a restart's loss reads its letter in its first request: one lost cause is
 *     one turn (owner, 2026-12-28), not the host's turn and then the letter's;
 *   - nothing settled is left untold: whenever a letter is due, the session's timer is set (also after a restart).
 *
 * Steps:
 *   TurnEnd / OtherStart / OtherEnd  the turn that left the calls ends; another turn runs and ends;
 *   Settle(h, k)  call h ends (ok, fail, stop, or routine: a routine call's success nobody waited on): a running turn takes every untold result at once, else the timer is set;
 *   CapPass       the cap's time after the turn's end passes;
 *   Fire          the timer claims what is due: a whole batch, or the cap letter (naming the open calls "late");
 *   Disarm        the timer ends: nothing due and no cap ahead;
 *   Crash / Start the server goes (its open calls are lost, which counts as done) and starts again; the host's own notice
 *                 of the loss may start a turn then, and a turn the crash cut goes on;
 *   Reads         that turn's first request, for which the mods' hook sends what is untold.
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
 *   "lateLetter"  - the host's turn over a loss reads its first request without the letter, which waits behind it -> OneLossTurn
 *   "lateStart"   - a turn starts without what settled before it          -> StartKnows
 *   "noCap"       - no cap: a stuck call holds its batch's results forever -> NoStuck
 *
 * Check: bun scripts/spec.ts mods/wake/TurnBatch.tla
 *
 * @reads mods/wake/handle.ts mods/wake/registry.ts cmd/wake/server.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANT Mutant

VARIABLES st, told, late, busy, ended, capPassed, capSent, lateCapSent, wakes, armed, up, badCap, badWake, badStart, awaited, badLoss, cut, opening, lossTurns

vars == <<st, told, late, busy, ended, capPassed, capSent, lateCapSent, wakes, armed, up, badCap, badWake, badStart, awaited, badLoss, cut, opening, lossTurns>>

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
  \* The crash cut a running turn; the host's turn over the loss has made no request yet; the turns the last crash's loss gave.
  /\ cut \in BOOLEAN /\ opening \in BOOLEAN /\ lossTurns \in 0..2

Init ==
  /\ st = [h \in H |-> "open"]
  /\ told = [h \in H |-> 0]
  /\ late = [h \in H |-> FALSE]
  /\ busy = TRUE /\ ended = FALSE /\ capPassed = FALSE /\ capSent = FALSE /\ lateCapSent = FALSE
  /\ wakes = 0 /\ armed = FALSE /\ up = TRUE /\ badCap = FALSE /\ badWake = FALSE /\ badStart = FALSE
  /\ awaited \in BOOLEAN /\ badLoss = "no"
  /\ cut = FALSE /\ opening = FALSE /\ lossTurns = 0

TurnEnd ==
  /\ up /\ busy /\ ~ended /\ ~opening
  /\ busy' = FALSE /\ ended' = TRUE /\ armed' = TRUE
  /\ UNCHANGED <<st, told, late, capPassed, capSent, lateCapSent, wakes, up, badCap, badWake, badStart, awaited, badLoss, cut, opening, lossTurns>>

OtherStart ==
  /\ up /\ ~busy /\ ended
  /\ busy' = TRUE
  \* The turn takes what settled before it, before its first request.
  /\ told' = IF Mutant = "lateStart" THEN told ELSE [h \in H |-> IF h \in Untold THEN told[h] + 1 ELSE told[h]]
  /\ badStart' = (badStart \/ \E h \in H : Result(h) /\ told'[h] = 0)
  /\ UNCHANGED <<st, late, ended, capPassed, capSent, lateCapSent, wakes, armed, up, badCap, badWake, awaited, badLoss, cut, opening, lossTurns>>

OtherEnd ==
  /\ up /\ busy /\ ended /\ ~opening
  /\ busy' = FALSE /\ armed' = TRUE
  \* It may be a new task, or the subagent's report to its parent.
  /\ awaited' \in BOOLEAN
  /\ UNCHANGED <<st, told, late, ended, capPassed, capSent, lateCapSent, wakes, up, badCap, badWake, badStart, badLoss, cut, opening, lossTurns>>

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
  /\ UNCHANGED <<late, busy, ended, capPassed, capSent, lateCapSent, up, badCap, badWake, badStart, awaited, badLoss, cut, opening, lossTurns>>

CapPass ==
  /\ ended /\ ~capPassed
  /\ capPassed' = TRUE
  /\ UNCHANGED <<st, told, late, busy, ended, capSent, lateCapSent, wakes, armed, up, badCap, badWake, badStart, awaited, badLoss, cut, opening, lossTurns>>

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
        \* A letter to an idle session starts a turn; one a running turn's first request missed gives one after it.
        /\ lossTurns' = IF (\E h \in taken : st[h] = "lost") /\ ~opening /\ (busy \/ ~notice) /\ lossTurns < 2 THEN lossTurns + 1 ELSE lossTurns
  /\ armed' = TRUE
  /\ UNCHANGED <<st, busy, ended, capPassed, up, badStart, awaited, cut, opening>>

Disarm ==
  /\ armed /\ ~DueM /\ ~FutureM
  /\ armed' = FALSE
  /\ UNCHANGED <<st, told, late, busy, ended, capPassed, capSent, lateCapSent, wakes, up, badCap, badWake, badStart, awaited, badLoss, cut, opening, lossTurns>>

\* The server goes: its open calls are lost (done), its timers and running turn with it.
Crash ==
  /\ up
  /\ up' = FALSE /\ armed' = FALSE /\ busy' = FALSE /\ ended' = TRUE
  /\ st' = [h \in H |-> IF st[h] = "open" THEN "lost" ELSE st[h]]
  /\ cut' = busy /\ opening' = FALSE /\ lossTurns' = 0
  /\ UNCHANGED <<told, late, capPassed, capSent, lateCapSent, wakes, badCap, badWake, badStart, awaited, badLoss>>

Start ==
  /\ ~up
  /\ up' = TRUE /\ armed' = (Mutant # "restartDrop")
  \* The host admits its notices of the loss first: a cut turn goes on, and one wakes a session whose work is open.
  /\ \E wakesHost \in BOOLEAN :
       /\ busy' = (cut \/ (wakesHost /\ awaited /\ \E h \in Untold : st[h] = "lost"))
       /\ opening' = busy'
       /\ lossTurns' = IF busy' THEN 1 ELSE 0
  /\ cut' = FALSE
  /\ UNCHANGED <<st, told, late, ended, capPassed, capSent, lateCapSent, wakes, badCap, badWake, badStart, awaited, badLoss>>

Reads ==
  /\ up /\ opening
  /\ opening' = FALSE
  /\ told' = IF Mutant = "lateLetter" THEN told ELSE Tell(Untold)
  /\ UNCHANGED <<st, late, busy, ended, capPassed, capSent, lateCapSent, wakes, armed, up, badCap, badWake, badStart, awaited, badLoss, cut, lossTurns>>

Next ==
  \/ TurnEnd \/ OtherStart \/ OtherEnd \/ CapPass \/ Fire \/ Disarm \/ Crash \/ Start \/ Reads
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
\* What one restart lost gives the session one turn.
OneLossTurn == lossTurns <= 1
=============================================================================
