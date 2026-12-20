---------------------------- MODULE SabbathWindow ----------------------------
(*
 * The Sabbath mod's window: the hour-before notice, the hard cutoff at rest
 * start, the continuation at rest end, and a restart during the notice hour.
 *
 * clock moves through beforeNotice -> noticeHour -> rest -> ended. In the
 * notice hour a notify-mode notice is sent once (noticed is durable: a restart
 * keeps it); StartWork models a turn starting, allowed outside the rest; at
 * rest start a running turn is interrupted and held; at rest end the held turn
 * opens and continues by itself. Restart during the notice hour changes no
 * durable fact (noticed keeps the notice sent).
 *
 * Mutants (one per guard, each its own configuration): "noticeTwice" sends a
 * second notice for the same week; "earlyWork" lets work start inside the rest;
 * "stuckHeld" never opens the work the Sabbath held; "wrongPlace" extends the
 * configured rest into the wrong phase (the notice hour is taken for the rest).
 *
 * Check: bun scripts/spec.ts mods/sabbath/SabbathWindow.tla
 *
 * @reads mods/sabbath/model.ts mods/sabbath/window.ts mods/sabbath/cutoff.ts decider/sabbath.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  Mutant

VARIABLES
  clock,       \* "beforeNotice" | "noticeHour" | "rest" | "ended"
  noticed,     \* this week's notice was sent (durable across a restart)
  notifyCount, \* how many notices were sent this week
  running,     \* a turn is running
  held,        \* the Sabbath interrupted a running turn and owes its continuation
  opened,      \* the held turn was continued at rest end
  broken,      \* the rules a history broke
  restarts     \* how many restarts happened in the notice hour

vars == <<clock, noticed, notifyCount, running, held, opened, broken, restarts>>

Phases == {"beforeNotice", "noticeHour", "rest", "ended"}

PluginResting ==
  IF Mutant = "wrongPlace"
  THEN clock = "noticeHour"
  ELSE clock = "rest"

TickToNoticeHour ==
  /\ clock = "beforeNotice"
  /\ clock' = "noticeHour"
  /\ UNCHANGED <<noticed, notifyCount, running, held, opened, broken, restarts>>

Notify ==
  /\ clock = "noticeHour"
  /\ notifyCount < 2
  /\ (~noticed \/ Mutant = "noticeTwice")
  /\ noticed' = TRUE
  /\ notifyCount' = notifyCount + 1
  /\ UNCHANGED <<clock, running, held, opened, broken, restarts>>

StartWork ==
  /\ clock /= "rest" \/ Mutant = "earlyWork"
  /\ ~running
  /\ running' = TRUE
  /\ broken' = broken \cup (IF clock = "rest" THEN {"workInRest"} ELSE {})
  /\ UNCHANGED <<clock, noticed, notifyCount, held, opened, restarts>>

RestBegins ==
  /\ clock = "noticeHour"
  /\ clock' = "rest"
  /\ running' = FALSE
  /\ held' = running
  /\ UNCHANGED <<noticed, notifyCount, opened, broken, restarts>>

RestEnds ==
  /\ clock = "rest"
  /\ clock' = "ended"
  /\ IF held
     THEN \/ (Mutant /= "stuckHeld" /\ held' = FALSE /\ opened' = TRUE)
          \/ (Mutant = "stuckHeld" /\ UNCHANGED <<held, opened>>)
     ELSE UNCHANGED <<held, opened>>
  /\ UNCHANGED <<noticed, notifyCount, running, broken, restarts>>

Restart ==
  /\ clock = "noticeHour"
  /\ restarts = 0
  /\ restarts' = restarts + 1
  /\ UNCHANGED <<clock, noticed, notifyCount, running, held, opened, broken>>

Init ==
  /\ clock = "beforeNotice"
  /\ noticed = FALSE
  /\ notifyCount = 0
  /\ running = FALSE
  /\ held = FALSE
  /\ opened = FALSE
  /\ broken = {}
  /\ restarts = 0

Next == TickToNoticeHour \/ Notify \/ StartWork \/ RestBegins \/ RestEnds \/ Restart

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ clock \in Phases
  /\ noticed \in BOOLEAN
  /\ notifyCount \in Nat
  /\ running \in BOOLEAN
  /\ held \in BOOLEAN
  /\ opened \in BOOLEAN
  /\ broken \subseteq {"workInRest"}
  /\ restarts \in Nat

\* One notice per session per week, also across restarts in the notice hour.
NoticeOnce == notifyCount <= 1

\* No work starts inside the rest.
WorkNeverStartsInRest == "workInRest" \notin broken

\* The work the Sabbath held at rest start opens at rest end.
HeldOpensAtRestEnd == (clock /= "ended") \/ ~held

\* The configured place's rest is the actual rest window, never another phase.
RestWindowMatchesPlace == PluginResting = (clock = "rest")
=============================================================================
