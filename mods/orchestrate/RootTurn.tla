------------------------------ MODULE RootTurn ------------------------------
(*
 * A root that orchestrates (its subagents, shells, monitors, mail) receives
 * background events at any moment, interleaved with its own model steps and
 * the end of each turn; its user writes at any moment too. The promises, in
 * the user's words: the root's turn stays short however many events keep
 * arriving (TurnBounded); what the user writes gets the model's next step,
 * ahead of every waiting event (UserFirst, UserNext); no event is lost or
 * delivered twice, and they arrive in the order they came (ExactlyOnce); the
 * turn timer shows the current turn's age (TimerShowsTurn).
 *
 * Main today (Mode "main"; the fork's packages/core session/inbox.ts `plan`
 * and session/runner/llm.ts `drain`): every courier admits its event as a
 * steer, and the composer sends the user's message as one; a step boundary
 * promotes every pending steer, in admission order, into the running turn,
 * and when the model stops, pending steers start another step of the same
 * execution, so it ends only when the events stop. The timer (mods/prime
 * pending.ts `loader`) counts from the first step after the last idle marker,
 * which only an execution's end writes; a restart writes none.
 *
 * The design (Mode "design"): an event never enters a running turn; the turn
 * ends when the model stops, and the events that came meanwhile start the next
 * turn as one digest, taken from the inbox in one atomic step (the inbox lock).
 * The user's message pre-empts: the next boundary, inside a turn or between
 * turns, takes it alone. The timer counts from the turn's first step, and from
 * the resumed step after a restart.
 *
 * Steps:
 *   Arrive      an event arrives (a subagent's report, a shell's end, a monitor's match, mail, a wake)
 *   Write       the user writes
 *   Begin       an idle root starts a turn on what waits
 *   Continue    the model takes another step of its own (it called a tool)
 *   Stop        the model ends its step in text
 *   Settle      what the boundary after the model stopped does: another step (main) or the turn's end
 *   Interrupt   the user stops the turn
 *   Restart     the server stops and starts; the turn resumes
 *
 * Mutant modes (Mode):
 *   "main"          today, as above
 *   "twoStepDigest" the design, with the digest read from the inbox, then the inbox cleared, as two steps
 *   "userQueued"    the design, with the user's message waiting for the turn's end like an event
 *
 * Check: bun scripts/spec.ts mods/orchestrate/RootTurn.tla
 *
 * @reads scenarios/root-turn-stays-short.ts tests/root-turn-stays-short.test.ts mods/prime/pending.ts
 *)
EXTENDS Naturals, Sequences

CONSTANTS Mode, K, MaxOwn

VARIABLES inbox, arrived, wrote, delivered, phase, own, extra, userBatch, skipped,
          clock, turnStart, shownSince, restarts, taking, snap

vars == <<inbox, arrived, wrote, delivered, phase, own, extra, userBatch, skipped,
          clock, turnStart, shownSince, restarts, taking, snap>>

USER == 0
IsEvent(x) == x # USER
Range(s) == {s[i] : i \in DOMAIN s}
Events(s) == SelectSeq(s, IsEvent)
UserWaits == USER \in Range(inbox)
Design == Mode # "main"

\* What a boundary takes from the inbox, and what it leaves.
Take == IF Design /\ UserWaits THEN <<USER>> ELSE inbox
Left == IF Design /\ UserWaits THEN Events(inbox) ELSE <<>>

Init ==
  /\ inbox = <<>> /\ arrived = 0 /\ wrote = FALSE /\ delivered = <<>>
  /\ phase = "idle" /\ own = 0 /\ extra = 0 /\ userBatch = <<>> /\ skipped = FALSE
  /\ clock = 0 /\ turnStart = 0 /\ shownSince = 0 /\ restarts = 0
  /\ taking = FALSE /\ snap = <<>>

Arrive ==
  /\ arrived < K
  /\ arrived' = arrived + 1 /\ inbox' = Append(inbox, arrived + 1)
  /\ UNCHANGED <<wrote, delivered, phase, own, extra, userBatch, skipped, clock, turnStart, shownSince, restarts, taking, snap>>

Write ==
  /\ ~wrote
  /\ wrote' = TRUE /\ inbox' = Append(inbox, USER)
  /\ UNCHANGED <<arrived, delivered, phase, own, extra, userBatch, skipped, clock, turnStart, shownSince, restarts, taking, snap>>

\* Deliver batch b into the step that starts now.
Deliver(b) ==
  /\ delivered' = delivered \o b
  /\ userBatch' = IF USER \in Range(b) THEN b ELSE userBatch

\* An idle root starts a turn: the timer starts with it.
Begin ==
  /\ phase = "idle" /\ inbox # <<>> /\ ~taking
  /\ (Mode = "twoStepDigest" /\ ~UserWaits) => FALSE
  /\ Deliver(Take) /\ inbox' = Left
  /\ skipped' = (skipped \/ (UserWaits /\ ~(USER \in Range(Take))))
  /\ phase' = "step" /\ own' = 1 /\ extra' = 0
  /\ clock' = clock + 1 /\ turnStart' = clock + 1 /\ shownSince' = clock + 1
  /\ UNCHANGED <<arrived, wrote, restarts, taking, snap>>

\* The mutant's digest: read first, cleared after; an event may arrive between the two.
Snapshot ==
  /\ Mode = "twoStepDigest" /\ phase = "idle" /\ inbox # <<>> /\ ~UserWaits /\ ~taking
  /\ taking' = TRUE /\ snap' = inbox
  /\ UNCHANGED <<inbox, arrived, wrote, delivered, phase, own, extra, userBatch, skipped, clock, turnStart, shownSince, restarts>>

Cleared ==
  /\ taking
  /\ Deliver(snap) /\ inbox' = <<>> /\ taking' = FALSE /\ snap' = <<>>
  /\ skipped' = skipped
  /\ phase' = "step" /\ own' = 1 /\ extra' = 0
  /\ clock' = clock + 1 /\ turnStart' = clock + 1 /\ shownSince' = clock + 1
  /\ UNCHANGED <<arrived, wrote, restarts>>

\* The model's own next step (it called a tool): a boundary inside the turn.
\* Main promotes every pending steer into it; the design only the user's message.
Continue ==
  /\ phase = "step" /\ own < MaxOwn
  /\ LET pre == Design /\ Mode # "userQueued"
         b == IF pre /\ UserWaits THEN <<USER>> ELSE IF Design THEN <<>> ELSE inbox
     IN /\ Deliver(b)
        /\ inbox' = IF Design THEN SelectSeq(inbox, LAMBDA x: x \notin Range(b)) ELSE <<>>
        /\ skipped' = (skipped \/ (UserWaits /\ ~(USER \in Range(b))))
  /\ own' = own + 1 /\ clock' = clock + 1
  /\ UNCHANGED <<arrived, wrote, phase, extra, turnStart, shownSince, restarts, taking, snap>>

Stop ==
  /\ phase = "step"
  /\ phase' = "between"
  /\ UNCHANGED <<inbox, arrived, wrote, delivered, own, extra, userBatch, skipped, clock, turnStart, shownSince, restarts, taking, snap>>

\* The model stopped. Main: pending steers start another step of the same execution (a new turn of the model's, the
\* timer not reset). The design and main with nothing pending: the turn ends (the idle marker).
Settle ==
  /\ phase = "between"
  /\ IF ~Design /\ inbox # <<>>
       THEN /\ Deliver(inbox) /\ inbox' = <<>>
            /\ phase' = "step" /\ own' = 1 /\ extra' = extra + 1
            /\ clock' = clock + 1 /\ turnStart' = clock + 1
            /\ UNCHANGED <<shownSince>>
       ELSE /\ phase' = "idle" /\ own' = 0 /\ extra' = 0
            /\ UNCHANGED <<inbox, delivered, userBatch, clock, turnStart, shownSince>>
  /\ UNCHANGED <<arrived, wrote, skipped, restarts, taking, snap>>

Interrupt ==
  /\ phase # "idle"
  /\ phase' = "idle" /\ own' = 0 /\ extra' = 0
  /\ UNCHANGED <<inbox, arrived, wrote, delivered, userBatch, skipped, clock, turnStart, shownSince, restarts, taking, snap>>

\* The server stops and starts mid-turn; the turn resumes (the fork's restart notice). The resumed turn counts anew.
Restart ==
  /\ phase = "step" /\ restarts < 1
  /\ restarts' = restarts + 1 /\ clock' = clock + 1 /\ turnStart' = clock + 1
  /\ shownSince' = IF Design THEN clock + 1 ELSE shownSince
  /\ UNCHANGED <<inbox, arrived, wrote, delivered, phase, own, extra, userBatch, skipped, restarts, taking, snap>>

Next == Arrive \/ Write \/ Begin \/ Snapshot \/ Cleared \/ Continue \/ Stop \/ Settle \/ Interrupt \/ Restart

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ arrived \in 0..K /\ wrote \in BOOLEAN /\ phase \in {"idle", "step", "between"}
  /\ own \in 0..MaxOwn /\ extra \in 0..K + 1 /\ restarts \in 0..1 /\ taking \in BOOLEAN

\* A turn's steps beyond the model's own: at most the one that takes what came during it.
TurnBounded == extra <= 1

\* The step that takes the user's message takes it alone, ahead of every waiting event.
UserFirst == userBatch \in {<<>>, <<USER>>}

\* No step starts while the user's message waits undelivered.
UserNext == ~skipped

\* Every event that arrived is delivered or waits, once each, in arrival order.
\* (A digest being read is still in the inbox.)
ExactlyOnce == Events(delivered \o inbox) = [i \in 1..arrived |-> i]

\* While a turn runs, the timer counts from that turn's first step.
TimerShowsTurn == phase # "idle" => shownSince = turnStart
=============================================================================
