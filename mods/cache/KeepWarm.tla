------------------------------ MODULE KeepWarm ------------------------------
(*
 * The cache plugin's keep-warm schedule: two sessions, two logins, a server
 * that may stop anywhere and start again. Each session's newest request
 * (a real one or a ping) opens a window; the schedule (the window and the
 * login its cache was written on) is durable, its timer and a ping about to
 * go are memory.
 *
 * The promise (owner, 2026-12-10: a status check "only ... if the cache was
 * almost about to go cold"): one ping a window at most, never once a real
 * turn has begun, never on a login the session has left (the cache went with
 * it), and a schedule a stop interrupts is armed again at the start.
 *
 * Verification hand-backs (an implementor session whose unit is in verify, at
 * most six pings per hand-back) are modelled beside this in KeepWarmVerify.tla.
 *
 * Steps, each atomic in the design:
 *   Begin  a real turn begins (a wake, a prompt, a child's report): its timer
 *          and a ping about to go are cancelled;
 *   Call   inside the turn, the step's request went out and its tool call
 *          starts (a long shell, a blocking question): a new window, written
 *          durably, its timer armed, for no request renews the cache until the
 *          call settles;
 *   Settle the call settles and the next step's request goes out: a new
 *          window, its timer and a ping about to go cancelled (the request is
 *          the turn's again);
 *   End    the turn's request went out and the turn ended: a new window,
 *          written durably, its timer armed;
 *   Fire   the timer fires and the decision says ping: the ping is about to go;
 *   Lapse  the timer fires and the decision says let it lapse: the schedule ends;
 *   Send   the ping goes: the next window is written durably first, then the
 *          request leaves (on a login other than the window's it is dropped);
 *   Move   the pool moves the session to the other login;
 *   Crash / Start  the server stops and starts; Start arms a timer for each
 *          durable schedule.
 *
 * Mutant modes:
 *   "none"          the design
 *   "noCancel"      a beginning turn leaves a ping about to go
 *   "noLoginCheck"  a ping goes whatever login the session is on now
 *   "sendFirst"     the ping leaves before its window is written: a stop
 *                   between sends it again for the same window
 *   "noWindow"      a ping opens no new window
 *   "volatile"      the schedule is memory only
 *   "oneTimer"      one timer for every session: arming one disarms another
 *   "noCallArm"     a tool call arms no timer (the runner before toolCalled):
 *                   a turn waiting on its call is never pinged
 *
 * Check: bun scripts/spec.ts mods/cache/KeepWarm.tla
 *
 * @reads mods/cache/keep-warm.ts mods/cache/keep-warm-model.ts cmd/cache/server.ts
 * @reads cmd/cache/keep-warm.ts mods/cache/plugin/keep-warm.ts
 *)
EXTENDS Integers

CONSTANT Mutant

VARIABLES up, turn, calls, login, window, sched, timer, inflight, sentNet, owed, pinged, inTurnPing, movedPing

vars == <<up, turn, calls, login, window, sched, timer, inflight, sentNet, owed, pinged, inTurnPing, movedPing>>

Sessions == {"a", "b"}
Logins == {"x", "y"}
MaxW == 2
None == [w |-> -1, on |-> "none"]
Other(l) == IF l = "x" THEN "y" ELSE "x"
Min(a, b) == IF a < b THEN a ELSE b
Arm(t, s) == IF Mutant = "oneTimer" THEN [u \in Sessions |-> u = s] ELSE [t EXCEPT ![s] = TRUE]

TypeOK ==
  /\ up \in BOOLEAN
  /\ turn \in [Sessions -> BOOLEAN]
  /\ calls \in [Sessions -> BOOLEAN]
  /\ login \in [Sessions -> Logins]
  /\ window \in [Sessions -> 0..MaxW]
  /\ sched \in [Sessions -> ([w : 0..MaxW, on : Logins] \cup {None})]
  /\ timer \in [Sessions -> BOOLEAN]
  /\ inflight \in [Sessions -> BOOLEAN]
  /\ sentNet \in [Sessions -> BOOLEAN]
  /\ owed \in [Sessions -> BOOLEAN]
  /\ pinged \in [Sessions -> [0..MaxW -> 0..2]]
  /\ inTurnPing \in BOOLEAN
  /\ movedPing \in BOOLEAN

Init ==
  /\ up = TRUE
  /\ turn = [s \in Sessions |-> FALSE]
  /\ calls = [s \in Sessions |-> FALSE]
  /\ login = [s \in Sessions |-> "x"]
  /\ window = [s \in Sessions |-> 0]
  /\ sched = [s \in Sessions |-> None]
  /\ timer = [s \in Sessions |-> FALSE]
  /\ inflight = [s \in Sessions |-> FALSE]
  /\ sentNet = [s \in Sessions |-> FALSE]
  /\ owed = [s \in Sessions |-> FALSE]
  /\ pinged = [s \in Sessions |-> [w \in 0..MaxW |-> 0]]
  /\ inTurnPing = FALSE
  /\ movedPing = FALSE

Begin(s) ==
  /\ up /\ ~turn[s]
  /\ turn' = [turn EXCEPT ![s] = TRUE]
  /\ timer' = [timer EXCEPT ![s] = FALSE]
  /\ inflight' = IF Mutant = "noCancel" THEN inflight ELSE [inflight EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<calls, up, login, window, sched, sentNet, owed, pinged, inTurnPing, movedPing>>

\* The step's request went out and its call starts: the window it opened is the call's to keep.
Call(s) ==
  /\ up /\ turn[s] /\ ~calls[s] /\ window[s] < MaxW
  /\ calls' = [calls EXCEPT ![s] = TRUE]
  /\ window' = [window EXCEPT ![s] = window[s] + 1]
  /\ sched' = [sched EXCEPT ![s] = [w |-> window[s] + 1, on |-> login[s]]]
  /\ timer' = IF Mutant = "noCallArm" THEN [timer EXCEPT ![s] = FALSE] ELSE Arm(timer, s)
  /\ inflight' = [inflight EXCEPT ![s] = FALSE]
  /\ owed' = [owed EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<up, turn, login, sentNet, pinged, inTurnPing, movedPing>>

\* The call settles and the next step's request goes out (`requested` cancels the timer and a ping under way).
Settle(s) ==
  /\ up /\ calls[s] /\ window[s] < MaxW
  /\ calls' = [calls EXCEPT ![s] = FALSE]
  /\ window' = [window EXCEPT ![s] = window[s] + 1]
  /\ sched' = [sched EXCEPT ![s] = [w |-> window[s] + 1, on |-> login[s]]]
  /\ timer' = [timer EXCEPT ![s] = FALSE]
  /\ inflight' = [inflight EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<up, turn, login, sentNet, owed, pinged, inTurnPing, movedPing>>

End(s) ==
  /\ up /\ turn[s] /\ ~calls[s] /\ window[s] < MaxW
  /\ turn' = [turn EXCEPT ![s] = FALSE]
  /\ window' = [window EXCEPT ![s] = window[s] + 1]
  /\ sched' = [sched EXCEPT ![s] = [w |-> window[s] + 1, on |-> login[s]]]
  /\ timer' = Arm(timer, s)
  /\ owed' = [owed EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<calls, up, login, inflight, sentNet, pinged, inTurnPing, movedPing>>

\* A turn's own request in flight renews the cache: the timer fires only outside a turn or over a call.
Requesting(s) == turn[s] /\ ~calls[s]

Fire(s) ==
  /\ up /\ timer[s] /\ ~Requesting(s) /\ ~inflight[s] /\ sched[s] # None
  /\ timer' = [timer EXCEPT ![s] = FALSE]
  /\ inflight' = [inflight EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<calls, up, turn, login, window, sched, sentNet, owed, pinged, inTurnPing, movedPing>>

Lapse(s) ==
  /\ up /\ timer[s]
  /\ timer' = [timer EXCEPT ![s] = FALSE]
  /\ sched' = [sched EXCEPT ![s] = None]
  /\ owed' = [owed EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<calls, up, turn, login, window, inflight, sentNet, pinged, inTurnPing, movedPing>>

\* The login check: the window's login is not the session's now, so the cache is gone with it.
Moved(s) == Mutant # "noLoginCheck" /\ sched[s].on # login[s]

Drop(s) ==
  /\ up /\ inflight[s] /\ sched[s] # None /\ Moved(s)
  /\ inflight' = [inflight EXCEPT ![s] = FALSE]
  /\ sched' = [sched EXCEPT ![s] = None]
  /\ owed' = [owed EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<calls, up, turn, login, window, timer, sentNet, pinged, inTurnPing, movedPing>>

\* What leaving does to the record of pings: one more for the window, and whether it broke a promise.
Leave(s) ==
  /\ pinged' = [pinged EXCEPT ![s][sched[s].w] = Min(pinged[s][sched[s].w] + 1, 2)]
  /\ inTurnPing' = (inTurnPing \/ Requesting(s))
  /\ movedPing' = (movedPing \/ sched[s].on # login[s])

\* The next window, written durably (noWindow mutant: none), and its timer.
Advance(s) ==
  /\ window' = IF Mutant = "noWindow" THEN window ELSE [window EXCEPT ![s] = window[s] + 1]
  /\ sched' = IF Mutant = "noWindow" THEN sched ELSE [sched EXCEPT ![s] = [w |-> window[s] + 1, on |-> login[s]]]
  /\ timer' = Arm(timer, s)

Send(s) ==
  /\ Mutant # "sendFirst"
  /\ up /\ inflight[s] /\ sched[s] # None /\ ~Moved(s) /\ window[s] < MaxW
  /\ Leave(s)
  /\ Advance(s)
  /\ inflight' = [inflight EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<calls, up, turn, login, sentNet, owed>>

\* sendFirst mutant: the request leaves, then (a separate step) its window is written.
SendNet(s) ==
  /\ Mutant = "sendFirst"
  /\ up /\ inflight[s] /\ ~sentNet[s] /\ sched[s] # None /\ ~Moved(s) /\ window[s] < MaxW
  /\ Leave(s)
  /\ sentNet' = [sentNet EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<calls, up, turn, login, window, sched, timer, inflight, owed>>

Record(s) ==
  /\ Mutant = "sendFirst"
  /\ up /\ sentNet[s] /\ window[s] < MaxW
  /\ Advance(s)
  /\ sentNet' = [sentNet EXCEPT ![s] = FALSE]
  /\ inflight' = [inflight EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<calls, up, turn, login, owed, pinged, inTurnPing, movedPing>>

Move(s) ==
  /\ login' = [login EXCEPT ![s] = Other(login[s])]
  /\ UNCHANGED <<calls, up, turn, window, sched, timer, inflight, sentNet, owed, pinged, inTurnPing, movedPing>>

Crash ==
  /\ up
  /\ up' = FALSE
  /\ turn' = [s \in Sessions |-> FALSE]
  /\ calls' = [s \in Sessions |-> FALSE]
  /\ timer' = [s \in Sessions |-> FALSE]
  /\ inflight' = [s \in Sessions |-> FALSE]
  /\ sentNet' = [s \in Sessions |-> FALSE]
  /\ sched' = IF Mutant = "volatile" THEN [s \in Sessions |-> None] ELSE sched
  /\ UNCHANGED <<login, window, owed, pinged, inTurnPing, movedPing>>

Start ==
  /\ ~up
  /\ up' = TRUE
  /\ timer' = IF Mutant = "oneTimer"
                 THEN [s \in Sessions |-> sched[s] # None /\ \A t \in Sessions : t # s => sched[t] = None]
                 ELSE [s \in Sessions |-> sched[s] # None]
  /\ UNCHANGED <<calls, turn, login, window, sched, inflight, sentNet, owed, pinged, inTurnPing, movedPing>>

Next ==
  \/ \E s \in Sessions :
       Begin(s) \/ Call(s) \/ Settle(s) \/ End(s) \/ Fire(s) \/ Lapse(s) \/ Drop(s) \/ Send(s) \/ SendNet(s) \/ Record(s) \/ Move(s)
  \/ Crash
  \/ Start

Spec == Init /\ [][Next]_vars

\* No double ping: one a window, also across a stop.
NoDoublePing == \A s \in Sessions : \A w \in 0..MaxW : pinged[s][w] <= 1

\* No ping while a real turn's request is in flight (a turn waiting on its tool call is pinged as an idle one is).
NoPingInTurn == ~inTurnPing

\* No ping on a login the session has left.
NoPingOnMovedLogin == ~movedPing

\* No lost schedule: a session owed a decision and not in a turn has its timer, or its ping under way, while the server runs.
NoLostSchedule == \A s \in Sessions : (up /\ owed[s] /\ ~turn[s]) => (timer[s] \/ inflight[s] \/ sentNet[s])
\* No lost wait on a call: a turn whose call holds it, owed a decision, has its timer or its ping under way.
NoLostCallWait == \A s \in Sessions : (up /\ calls[s] /\ owed[s]) => (timer[s] \/ inflight[s] \/ sentNet[s])
=============================================================================
