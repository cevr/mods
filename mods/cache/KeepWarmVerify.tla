---------------------------- MODULE KeepWarmVerify ----------------------------
(*
 * Keep-warm's verification wait (riff 2026-12-16, proposal 1): an implementor
 * session that handed back while its unit is in verify keeps its cache warm
 * as a waiting session does, at most Cap pings per hand-back (six in the
 * code, `VERIFICATION_PINGS`; two here so a third ping has a counterexample),
 * and stops at once when the verdict is accepted, the unit lands, closes or
 * drops, the unit state becomes unreadable, a new turn starts, the pool holds
 * the send, the login moves, or a later hand-back opens its own count.
 *
 * Modelled beside KeepWarm.tla so the existing configurations' state space
 * stays as it was: KeepWarm.tla's schedule and turns are assumed, and this
 * module steps the verification wait against the events that stop it. One
 * session, two rounds, one server (stops are KeepWarm.tla's).
 *
 * Steps, each atomic in the design:
 *   Begin      a real turn starts: its timer and a ping about to go are cancelled;
 *   HandBack   the turn ends handing the unit back at the next round: durable
 *              schedule opened for the round, count reset, timer armed;
 *   Fire       the timer fires and reads the unit state: verifying and under
 *              the cap decides a ping, anything else lapses the schedule;
 *   Lapse      that read decides no ping: the schedule ends;
 *   Send       after the sleep the send step re-reads the unit state, hold and
 *              login: still verifying, unheld, same login and under the cap
 *              sends the ping (next window, timer re-armed);
 *   Drop       the send-step read says no (verdict, close, drop, unknown, new
 *              turn, hold, login move): the schedule ends, no ping;
 *   Accept / Land / Close / DropUnit  the unit's verify ends (timer stays armed);
 *   Unreadable the ledger cannot be read (unknown is not verifying, never pings);
 *   Hold / Release  the pool holds and releases the session's send;
 *   Move       the pool moves the session to the other login.
 *
 * Mutant modes:
 *   "none"             the design
 *   "noCap"            the read ignores the per-hand-back cap
 *   "noStopOnVerdict"  the read treats accepted/landed/closed/dropped as verifying
 *   "noRecheck"        the send relies on Fire's read after the sleep, no fresh read
 *   "noReset"          a later hand-back keeps the previous hand-back's count
 *
 * Check: bun scripts/spec.ts mods/cache/KeepWarmVerify.tla
 *
 * @reads mods/cache/keep-warm.ts mods/cache/keep-warm-model.ts mods/cache/plugin/keep-warm.ts
 * @reads mods/orchestrate/verify-wait.ts cmd/orchestrate/server.ts
 *)
EXTENDS Integers

CONSTANT Mutant

Cap == 2
MaxW == 6
Rounds == 1..2
NoneSched == [w |-> -1, on |-> "none", round |-> 0]

VARIABLES turn, round, unit, login, sched, timer, inflight, seen, count, pinged, held, window, stopPing, unknownPing, heldPing, movedPing, inTurnPing

vars == <<turn, round, unit, login, sched, timer, inflight, seen, count, pinged, held, window, stopPing, unknownPing, heldPing, movedPing, inTurnPing>>

TypeOK ==
  /\ turn \in BOOLEAN
  /\ round \in 0..2
  /\ unit \in {"none", "open", "accepted", "landed", "closed", "dropped", "unknown"}
  /\ login \in {"x", "y"}
  /\ sched \in ([w : 0..MaxW, on : {"x", "y"}, round : Rounds] \cup {NoneSched})
  /\ timer \in BOOLEAN
  /\ inflight \in BOOLEAN
  /\ seen \in BOOLEAN
  /\ count \in 0..Cap + 1
  /\ pinged \in [Rounds -> 0..Cap + 1]
  /\ held \in BOOLEAN
  /\ window \in 0..MaxW
  /\ stopPing \in BOOLEAN
  /\ unknownPing \in BOOLEAN
  /\ heldPing \in BOOLEAN
  /\ movedPing \in BOOLEAN
  /\ inTurnPing \in BOOLEAN

Init ==
  /\ turn = FALSE
  /\ round = 0
  /\ unit = "none"
  /\ login = "x"
  /\ sched = NoneSched
  /\ timer = FALSE
  /\ inflight = FALSE
  /\ seen = FALSE
  /\ count = 0
  /\ pinged = [r \in Rounds |-> 0]
  /\ held = FALSE
  /\ window = 0
  /\ stopPing = FALSE
  /\ unknownPing = FALSE
  /\ heldPing = FALSE
  /\ movedPing = FALSE
  /\ inTurnPing = FALSE

Other(l) == IF l = "x" THEN "y" ELSE "x"
Min(a, b) == IF a < b THEN a ELSE b
Moved == sched # NoneSched /\ sched.on # login

\* What the current read of the unit says, before the cap and hold/login checks.
VerifyingRead ==
  /\ sched # NoneSched
  /\ sched.round = round
  /\ round > 0
  /\ ~turn
  /\ IF Mutant = "noStopOnVerdict"
        THEN unit \in {"open", "accepted", "landed", "closed", "dropped"}
        ELSE unit = "open"

UnderCap == Mutant = "noCap" \/ count < Cap
ReadSaysPing == VerifyingRead /\ UnderCap

\* The send step re-reads the unit state after the sleep; noRecheck relies on Fire's read.
SendOK ==
  /\ ~held
  /\ ~Moved
  /\ window < MaxW
  /\ UnderCap
  /\ IF Mutant = "noRecheck" THEN seen ELSE VerifyingRead

Begin ==
  /\ ~turn
  /\ turn' = TRUE
  /\ timer' = FALSE
  /\ inflight' = FALSE
  /\ seen' = FALSE
  /\ UNCHANGED <<round, unit, login, sched, count, pinged, held, window, stopPing, unknownPing, heldPing, movedPing, inTurnPing>>

HandBack ==
  /\ turn /\ round < 2 /\ window < MaxW
  /\ turn' = FALSE
  /\ round' = round + 1
  /\ unit' = "open"
  /\ window' = window + 1
  /\ sched' = [w |-> window + 1, on |-> login, round |-> round + 1]
  /\ timer' = TRUE
  /\ inflight' = FALSE
  /\ seen' = FALSE
  /\ count' = IF Mutant = "noReset" THEN count ELSE 0
  /\ UNCHANGED <<login, pinged, held, stopPing, unknownPing, heldPing, movedPing, inTurnPing>>

\* The timer fires: the read of the unit state decides a ping or a lapse.
Fire ==
  /\ timer /\ ~inflight /\ sched # NoneSched
  /\ ReadSaysPing
  /\ timer' = FALSE
  /\ inflight' = TRUE
  /\ seen' = TRUE
  /\ UNCHANGED <<turn, round, unit, login, sched, count, pinged, held, window, stopPing, unknownPing, heldPing, movedPing, inTurnPing>>

Lapse ==
  /\ timer /\ ~inflight /\ sched # NoneSched
  /\ ~ReadSaysPing
  /\ timer' = FALSE
  /\ inflight' = FALSE
  /\ seen' = FALSE
  /\ sched' = NoneSched
  /\ count' = 0
  /\ UNCHANGED <<turn, round, unit, login, pinged, held, window, stopPing, unknownPing, heldPing, movedPing, inTurnPing>>

\* The ping leaves after the sleep's fresh read: the next window and its timer follow.
Send ==
  /\ inflight /\ sched # NoneSched /\ SendOK
  /\ inflight' = FALSE
  /\ seen' = FALSE
  /\ window' = window + 1
  /\ sched' = [w |-> window + 1, on |-> login, round |-> sched.round]
  /\ timer' = TRUE
  /\ count' = Min(count + 1, Cap + 1)
  /\ pinged' = [pinged EXCEPT ![sched.round] = Min(pinged[sched.round] + 1, Cap + 1)]
  /\ stopPing' = (stopPing \/ round = 0 \/ sched.round # round \/ turn \/ unit \in {"none", "accepted", "landed", "closed", "dropped"})
  /\ unknownPing' = (unknownPing \/ unit = "unknown")
  /\ heldPing' = (heldPing \/ held)
  /\ movedPing' = (movedPing \/ sched.on # login)
  /\ inTurnPing' = (inTurnPing \/ turn)
  /\ UNCHANGED <<turn, round, unit, login, held>>

Drop ==
  /\ inflight /\ sched # NoneSched
  /\ ~SendOK
  /\ inflight' = FALSE
  /\ seen' = FALSE
  /\ sched' = NoneSched
  /\ count' = 0
  /\ UNCHANGED <<turn, round, unit, login, timer, pinged, held, window, stopPing, unknownPing, heldPing, movedPing, inTurnPing>>

UnitEnds(v) ==
  /\ unit = "open"
  /\ unit' = v
  /\ UNCHANGED <<turn, round, login, sched, timer, inflight, seen, count, pinged, held, window, stopPing, unknownPing, heldPing, movedPing, inTurnPing>>

Accept == UnitEnds("accepted")
Land == UnitEnds("landed")
Close == UnitEnds("closed")
DropUnit == UnitEnds("dropped")

Unreadable ==
  /\ round > 0 /\ unit \in {"open", "accepted", "landed", "closed", "dropped"}
  /\ unit' = "unknown"
  /\ UNCHANGED <<turn, round, login, sched, timer, inflight, seen, count, pinged, held, window, stopPing, unknownPing, heldPing, movedPing, inTurnPing>>

Hold ==
  /\ ~held
  /\ held' = TRUE
  /\ UNCHANGED <<turn, round, unit, login, sched, timer, inflight, seen, count, pinged, window, stopPing, unknownPing, heldPing, movedPing, inTurnPing>>

Release ==
  /\ held
  /\ held' = FALSE
  /\ UNCHANGED <<turn, round, unit, login, sched, timer, inflight, seen, count, pinged, window, stopPing, unknownPing, heldPing, movedPing, inTurnPing>>

Move ==
  /\ login' = Other(login)
  /\ UNCHANGED <<turn, round, unit, sched, timer, inflight, seen, count, pinged, held, window, stopPing, unknownPing, heldPing, movedPing, inTurnPing>>

Next ==
  \/ Begin \/ HandBack
  \/ Fire \/ Lapse \/ Send \/ Drop
  \/ Accept \/ Land \/ Close \/ DropUnit \/ Unreadable
  \/ Hold \/ Release \/ Move

Spec == Init /\ [][Next]_vars /\ WF_vars(Fire) /\ WF_vars(Send) /\ WF_vars(Drop) /\ WF_vars(Lapse)

\* At most Cap verification pings per hand-back (six in the code).
AtMostCapPerHandBack == \A r \in Rounds : pinged[r] <= Cap

\* No ping leaves once the verdict is accepted, the unit landed, closed or dropped, or a new turn began.
NoPingAfterVerdict == ~stopPing

\* No ping leaves while the unit state is unknown (unreadable is not verifying).
NoPingWhenUnknown == ~unknownPing

\* No ping leaves while the pool holds the session's send.
NoPingWhileHeld == ~heldPing

\* No ping leaves on a login the session has left.
NoPingOnMovedLogin == ~movedPing

\* No ping leaves during a real turn.
NoPingInTurn == ~inTurnPing

\* The schedule's count is its own hand-back's pings: a later hand-back starts at zero.
FreshCountPerHandBack == count = IF sched = NoneSched THEN 0 ELSE pinged[sched.round]

\* A verifying hand-back with a clean armed timer is pinged at least once unless something stops it.
VerifyPinged ==
  \A r \in Rounds :
    ((round = r /\ ~turn /\ unit = "open" /\ sched # NoneSched /\ sched.round = r
        /\ count = 0 /\ timer /\ ~held /\ sched.on = login)
      ~> (pinged[r] > 0 \/ round # r \/ turn \/ unit # "open" \/ sched = NoneSched \/ held \/ sched.on # login))
=============================================================================
