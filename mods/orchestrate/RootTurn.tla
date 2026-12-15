------------------------------ MODULE RootTurn ------------------------------
(*
 * A root that orchestrates (its subagents, shells, monitors, jobs) receives
 * background events at any moment, interleaved with its own model steps and
 * the end of each turn; its user writes at any moment too. The promises, in
 * the user's words: the root's turn stays short however many events keep
 * arriving (TurnBounded); what the user writes gets the model's next step,
 * ahead of every waiting event (UserFirst, UserNext); no event is lost or
 * delivered twice, and they arrive in the order they came (ExactlyOnce); the
 * turn timer shows the current turn's age (TimerShowsTurn); nothing waits
 * forever: input that waits never leaves the root idle (WakingNeverIdles).
 *
 * The root is a session with no parent (the owner's ruling: orchestrators
 * only), attended or not: an unattended root follows the same rule. The bound
 * (TurnBounded) is claimed for roots; a subagent keeps main's delivery below,
 * its results steered into its running turn (the fork decides it at one seam,
 * packages/core session/inbox.ts `backgroundDelivery`; the law's subagent
 * case is tests/root-turn-stays-short.test.ts (e)).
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
 * The design (Mode "design", the fix: the fork's two commits and the escape
 * mod's digest): an event never enters a running turn (a background result is
 * queued for a root); the turn ends when the model stops (the execution ends,
 * DrainResult.TurnEnded), and the events that came meanwhile start the next
 * turn (the coordinator's successor, which asks the inbox first) as one
 * digest, taken from the inbox in one atomic step (the inbox lock). The
 * user's message pre-empts: the next boundary, inside a turn or between
 * turns, takes it alone. The timer counts from the turn's first step, and from
 * the resumed step after a restart. A wake (an arrival at an idle root, or
 * input left at a turn's end) starts the next turn: the root is "waking" until
 * it begins; only the user's interrupt leaves input waiting while idle, until
 * the next arrival wakes it.
 *
 * Steps:
 *   Arrive      an event arrives (a subagent's report, a shell's end, a monitor's match, a job's end, a wake;
 *               a cross-session message, a question's answer, a queue or Leaf verdict is the sender's or the
 *               owner's word and stays a steer)
 *   Write       the user writes
 *   Begin       a waking root starts a turn on what waits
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
 *   "endIdle"       the design, with input left at a turn's end waiting for a wake that never comes
 *                   (a successor that starts only on some input, as an early cut of the fix did)
 *
 * Check: bun scripts/spec.ts mods/orchestrate/RootTurn.tla
 *
 * @reads scenarios/root-turn-stays-short.ts tests/root-turn-stays-short.test.ts mods/prime/pending.ts
 *)
EXTENDS Naturals, Sequences

CONSTANTS Mode, K, MaxOwn

VARIABLES inbox, arrived, wrote, delivered, phase, own, extra, userBatch, skipped,
          clock, turnStart, shownSince, restarts, taking, snap, halted

vars == <<inbox, arrived, wrote, delivered, phase, own, extra, userBatch, skipped,
          clock, turnStart, shownSince, restarts, taking, snap, halted>>

USER == 0
IsEvent(x) == x # USER
Range(s) == {s[i] : i \in DOMAIN s}
Events(s) == SelectSeq(s, IsEvent)
UserWaits == USER \in Range(inbox)
Design == Mode # "main"

\* What a boundary takes from the inbox, and what it leaves.
Take == IF Design /\ UserWaits THEN <<USER>> ELSE inbox
Left == IF Design /\ UserWaits THEN Events(inbox) ELSE <<>>

\* The root starts idle, or in the first step of its first turn (on a prompt the model does not count: the run's opening).
Init ==
  /\ inbox = <<>> /\ arrived = 0 /\ wrote = FALSE /\ delivered = <<>>
  /\ extra = 0 /\ userBatch = <<>> /\ skipped = FALSE
  /\ \/ /\ phase = "idle" /\ own = 0 /\ clock = 0 /\ turnStart = 0 /\ shownSince = 0
     \/ /\ phase = "step" /\ own = 1 /\ clock = 1 /\ turnStart = 1 /\ shownSince = 1
  /\ restarts = 0 /\ taking = FALSE /\ snap = <<>> /\ halted = FALSE

\* An arrival at an idle root rings its doorbell: it is waking until it begins.
Ring == IF phase = "idle" THEN "waking" ELSE phase

Arrive ==
  /\ arrived < K
  /\ arrived' = arrived + 1 /\ inbox' = Append(inbox, arrived + 1) /\ phase' = Ring
  /\ UNCHANGED <<wrote, delivered, own, extra, userBatch, skipped, clock, turnStart, shownSince, restarts, taking, snap, halted>>

Write ==
  /\ ~wrote
  /\ wrote' = TRUE /\ inbox' = Append(inbox, USER) /\ phase' = Ring
  /\ UNCHANGED <<arrived, delivered, own, extra, userBatch, skipped, clock, turnStart, shownSince, restarts, taking, snap, halted>>

\* Deliver batch b into the step that starts now.
Deliver(b) ==
  /\ delivered' = delivered \o b
  /\ userBatch' = IF USER \in Range(b) THEN b ELSE userBatch

\* A waking root starts a turn: the timer starts with it.
Begin ==
  /\ phase = "waking" /\ inbox # <<>> /\ ~taking
  /\ (Mode = "twoStepDigest" /\ ~UserWaits) => FALSE
  /\ Deliver(Take) /\ inbox' = Left
  /\ skipped' = (skipped \/ (UserWaits /\ ~(USER \in Range(Take))))
  /\ phase' = "step" /\ own' = 1 /\ extra' = 0
  /\ clock' = clock + 1 /\ turnStart' = clock + 1 /\ shownSince' = clock + 1 /\ halted' = FALSE
  /\ UNCHANGED <<arrived, wrote, restarts, taking, snap>>

\* The mutant's digest: read first, cleared after; an event may arrive between the two.
Snapshot ==
  /\ Mode = "twoStepDigest" /\ phase = "waking" /\ inbox # <<>> /\ ~UserWaits /\ ~taking
  /\ taking' = TRUE /\ snap' = inbox
  /\ UNCHANGED <<inbox, arrived, wrote, delivered, phase, own, extra, userBatch, skipped, clock, turnStart, shownSince, restarts, halted>>

Cleared ==
  /\ taking
  /\ Deliver(snap) /\ inbox' = <<>> /\ taking' = FALSE /\ snap' = <<>>
  /\ skipped' = skipped
  /\ phase' = "step" /\ own' = 1 /\ extra' = 0
  /\ clock' = clock + 1 /\ turnStart' = clock + 1 /\ shownSince' = clock + 1 /\ halted' = FALSE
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
  /\ UNCHANGED <<arrived, wrote, phase, extra, turnStart, shownSince, restarts, taking, snap, halted>>

Stop ==
  /\ phase = "step"
  /\ phase' = "between"
  /\ UNCHANGED <<inbox, arrived, wrote, delivered, own, extra, userBatch, skipped, clock, turnStart, shownSince, restarts, taking, snap, halted>>

\* The model stopped. Main: pending steers start another step of the same execution (a new turn of the model's, the
\* timer not reset). The design and main with nothing pending: the turn ends (the idle marker). The design with input
\* waiting: the turn ends and the root is waking (the coordinator's successor finds the input and starts the next turn);
\* the "endIdle" mutant leaves it idle.
Settle ==
  /\ phase = "between"
  /\ IF ~Design /\ inbox # <<>>
       THEN /\ Deliver(inbox) /\ inbox' = <<>>
            /\ phase' = "step" /\ own' = 1 /\ extra' = extra + 1
            /\ clock' = clock + 1 /\ turnStart' = clock + 1
            /\ UNCHANGED <<shownSince>>
       ELSE /\ phase' = IF inbox # <<>> /\ Mode # "endIdle" THEN "waking" ELSE "idle"
            /\ own' = 0 /\ extra' = 0
            /\ UNCHANGED <<inbox, delivered, userBatch, clock, turnStart, shownSince>>
  /\ UNCHANGED <<arrived, wrote, skipped, restarts, taking, snap, halted>>

\* The user stops the turn (or the waking root): what waits stays for the next wake (the interrupt claims the wakes so far).
Interrupt ==
  /\ phase # "idle" /\ ~taking
  /\ phase' = "idle" /\ own' = 0 /\ extra' = 0 /\ halted' = TRUE
  /\ UNCHANGED <<inbox, arrived, wrote, delivered, userBatch, skipped, clock, turnStart, shownSince, restarts, taking, snap>>

\* The server stops and starts mid-turn; the turn resumes (the fork's restart notice). The resumed turn counts anew.
Restart ==
  /\ phase = "step" /\ restarts < 1
  /\ restarts' = restarts + 1 /\ clock' = clock + 1 /\ turnStart' = clock + 1
  /\ shownSince' = IF Design THEN clock + 1 ELSE shownSince
  /\ UNCHANGED <<inbox, arrived, wrote, delivered, phase, own, extra, userBatch, skipped, restarts, taking, snap, halted>>

Next == Arrive \/ Write \/ Begin \/ Snapshot \/ Cleared \/ Continue \/ Stop \/ Settle \/ Interrupt \/ Restart

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ arrived \in 0..K /\ wrote \in BOOLEAN /\ phase \in {"idle", "waking", "step", "between"} /\ halted \in BOOLEAN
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
TimerShowsTurn == phase \in {"step", "between"} => shownSince = turnStart

\* Nothing waits forever: a root with input waiting is never idle (it is waking, or in a turn), save after the user's
\* interrupt, until the next arrival wakes it.
WakingNeverIdles == (phase = "idle" /\ ~halted) => inbox = <<>>
=============================================================================
