---------------------------- MODULE KeepWarmWaits ----------------------------
(*
 * What keep-warm reads a subagent waits on, against its turns, its shells, the
 * wakes their ends owe, server stops and the Sabbath's rest (the daily riff
 * 2026-12-14: a subagent waiting on its own shell had its five-minute cache
 * lapse, its idle read as its finish, or its waits forgotten by a restart).
 *
 * The fork's truth (packages/core session/execution/subagent-report.ts
 * `prepare`): a subagent whose turn ends with its own work running, but a
 * shell started detached, withholds its report; that work's end wakes it. One
 * ending with none of it reports: it is done (`reported`).
 *
 * What keep-warm keeps (mods/cache/plugin/keep-warm.ts `heardIdle`, `waitsFrom`):
 * at the idle, "bg" when the subagent holds its own work, "finished" when not;
 * in memory (`mem`) and in the plugin's storage (`dur`). The schedule is
 * durable (KeepWarm.tla models it alone), its timer memory. At the timer the
 * decision reads `mem`: "bg" pings, anything else, or the rest, ends the
 * schedule (`Lapse`).
 *
 * Steps:
 *   Begin          a turn begins (a prompt, a wake): the waits are cleared and stored so;
 *   StartShell     inside the turn, a shell it owns starts, not detached;
 *   StartDetached  inside the turn, a shell started detached;
 *   ShellEnd       its shell ends, up or down: a wake is owed (`pending`);
 *   DetachedEnd    the detached shell ends;
 *   Idle           the turn ends: the waits heard and stored, its schedule written and timer armed;
 *   Fire           the timer fires: a ping, or the schedule's end;
 *   Crash / Start  the server stops (a turn it cuts owes a wake: the fork's restart recovery) and starts again,
 *                  the waits read back from storage and a timer armed for each schedule;
 *   RestBegins / RestEnds  the Sabbath's rest: every schedule ends as it begins.
 *
 * Mutant modes:
 *   "none"           the design
 *   "idleFinishes"   every subagent idle is its finish (mods 93c5117f)
 *   "volatileWaits"  the waits are memory only (before this change)
 *   "detachedHolds"  a detached shell is counted as held work: a done subagent is pinged
 *   "restPings"      the decision ignores the rest
 *
 * Check: bun scripts/spec.ts mods/cache/KeepWarmWaits.tla
 *
 * @reads cmd/cache/keep-warm.ts mods/cache/plugin/keep-warm.ts mods/cache/keep-warm-model.ts
 *)
EXTENDS Naturals

CONSTANT Mutant

VARIABLES up, turn, held, loose, pending, reported, mem, dur, sched, timer, rest, lost, pingedDone, pingedRest

vars == <<up, turn, held, loose, pending, reported, mem, dur, sched, timer, rest, lost, pingedDone, pingedRest>>

Kept == {"none", "bg", "finished"}

TypeOK ==
  /\ up \in BOOLEAN /\ turn \in BOOLEAN /\ held \in BOOLEAN /\ loose \in BOOLEAN
  /\ pending \in BOOLEAN /\ reported \in BOOLEAN
  /\ mem \in Kept /\ dur \in Kept
  /\ sched \in BOOLEAN /\ timer \in BOOLEAN /\ rest \in BOOLEAN
  /\ lost \in BOOLEAN /\ pingedDone \in BOOLEAN /\ pingedRest \in BOOLEAN

Init ==
  /\ up = TRUE /\ turn = FALSE /\ held = FALSE /\ loose = FALSE
  /\ pending = FALSE /\ reported = FALSE
  /\ mem = "none" /\ dur = "none"
  /\ sched = FALSE /\ timer = FALSE /\ rest = FALSE
  /\ lost = FALSE /\ pingedDone = FALSE /\ pingedRest = FALSE

Store(k) == IF Mutant = "volatileWaits" THEN "none" ELSE k

Begin ==
  /\ up /\ ~turn
  /\ turn' = TRUE /\ pending' = FALSE /\ reported' = FALSE
  /\ mem' = "none" /\ dur' = Store("none") /\ timer' = FALSE
  /\ UNCHANGED <<up, held, loose, sched, rest, lost, pingedDone, pingedRest>>

StartShell ==
  /\ up /\ turn /\ ~held
  /\ held' = TRUE
  /\ UNCHANGED <<up, turn, loose, pending, reported, mem, dur, sched, timer, rest, lost, pingedDone, pingedRest>>

StartDetached ==
  /\ up /\ turn /\ ~loose
  /\ loose' = TRUE
  /\ UNCHANGED <<up, turn, held, pending, reported, mem, dur, sched, timer, rest, lost, pingedDone, pingedRest>>

ShellEnd ==
  /\ held
  /\ held' = FALSE /\ pending' = TRUE
  /\ UNCHANGED <<up, turn, loose, reported, mem, dur, sched, timer, rest, lost, pingedDone, pingedRest>>

DetachedEnd ==
  /\ loose
  /\ loose' = FALSE
  /\ UNCHANGED <<up, turn, held, pending, reported, mem, dur, sched, timer, rest, lost, pingedDone, pingedRest>>

\* What keep-warm hears at the idle (heardIdle).
Heard ==
  IF Mutant = "idleFinishes" THEN "finished"
  ELSE IF held \/ (Mutant = "detachedHolds" /\ loose) THEN "bg"
  ELSE "finished"

Idle ==
  /\ up /\ turn /\ ~pending
  /\ turn' = FALSE
  /\ reported' = ~held
  /\ mem' = Heard /\ dur' = Store(Heard)
  /\ sched' = TRUE /\ timer' = TRUE
  /\ UNCHANGED <<up, held, loose, pending, rest, lost, pingedDone, pingedRest>>

\* The decision: a ping while the waits say "bg" outside the rest; else the schedule ends.
Pings == mem = "bg" /\ (~rest \/ Mutant = "restPings")

Fire ==
  /\ up /\ timer /\ sched /\ ~turn
  /\ IF Pings
       THEN /\ pingedDone' = (pingedDone \/ reported)
            /\ pingedRest' = (pingedRest \/ rest)
            /\ UNCHANGED <<sched, timer, lost>>
       ELSE /\ sched' = FALSE /\ timer' = FALSE
            /\ lost' = (lost \/ (held /\ ~pending /\ ~rest))
            /\ UNCHANGED <<pingedDone, pingedRest>>
  /\ UNCHANGED <<up, turn, held, loose, pending, reported, mem, dur, rest>>

Crash ==
  /\ up
  /\ up' = FALSE /\ turn' = FALSE
  /\ pending' = (pending \/ turn)
  /\ mem' = "none" /\ timer' = FALSE
  /\ UNCHANGED <<held, loose, reported, dur, sched, rest, lost, pingedDone, pingedRest>>

Start ==
  /\ ~up
  /\ up' = TRUE /\ mem' = dur /\ timer' = sched
  /\ UNCHANGED <<turn, held, loose, pending, reported, dur, sched, rest, lost, pingedDone, pingedRest>>

RestBegins ==
  /\ ~rest
  /\ rest' = TRUE /\ sched' = FALSE /\ timer' = FALSE
  /\ UNCHANGED <<up, turn, held, loose, pending, reported, mem, dur, lost, pingedDone, pingedRest>>

RestEnds ==
  /\ rest
  /\ rest' = FALSE
  /\ UNCHANGED <<up, turn, held, loose, pending, reported, mem, dur, sched, timer, lost, pingedDone, pingedRest>>

Next ==
  \/ Begin \/ StartShell \/ StartDetached \/ ShellEnd \/ DetachedEnd \/ Idle \/ Fire
  \/ Crash \/ Start \/ RestBegins \/ RestEnds

Spec == Init /\ [][Next]_vars

\* No lost wait: a subagent waiting on its own shell (no wake owed yet) never has its schedule ended outside the rest,
\* across stops and wakes.
NoLostHeldWait == ~lost

\* No ping of a subagent that is done (it reported): a detached shell it left resumes nothing.
NoPingDone == ~pingedDone

\* Never a ping during the Sabbath's rest.
NoPingInRest == ~pingedRest
=============================================================================
