------------------------------- MODULE AcceptLock -------------------------------
(*
 * The machine's accept lock between a yielding deep run and land runs
 * (scripts/accept.ts, scripts/accept-yield.ts).
 *
 * Roles: one deep run ("deep") working through owed files, and land runs
 * (Lands: a land's accept:land, or one run by hand in another checkout).
 * One flock, released by the kernel when its holder dies. A waiting land run
 * that sees the deep run holding the lock sets a wanted mark carrying its own
 * name; a mark whose setter is dead counts as unset. When CheckYieldGuard = TRUE,
 * the deep run starts no new file while a live mark is set, stops any running
 * file (keeping it owed), releases the lock, and retakes it only once no live
 * mark remains.
 *
 * Check: bun scripts/spec.ts mods/orchestrate/AcceptLock.tla
 *
 * @reads scripts/accept.ts scripts/accept-yield.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  Lands,
  Files,
  YieldBound,
  CheckYieldGuard

VARIABLES
  holder,
  phase,
  wanted,
  running,
  passed,
  stopped,
  finished,
  heldWhileWanted

vars == <<holder, phase, wanted, running, passed, stopped, finished, heldWhileWanted>>

Runs == Lands \cup {"deep"}
Phases == {"Idle", "Waiting", "Holding", "Done", "Dead"}

Alive(who) == phase[who] # "Dead"
LiveWanted == {who \in wanted : Alive(who)}
BumpHeld == IF heldWhileWanted <= YieldBound THEN heldWhileWanted + 1 ELSE heldWhileWanted

TypeOK ==
  /\ holder \in Runs \cup {""}
  /\ phase \in [Runs -> Phases]
  /\ wanted \subseteq Lands
  /\ running \in Files \cup {""}
  /\ passed \subseteq Files
  /\ stopped \subseteq Files
  /\ finished \subseteq Files
  /\ heldWhileWanted \in 0..(YieldBound + 1)

Init ==
  /\ holder = ""
  /\ phase = [who \in Runs |-> "Idle"]
  /\ wanted = {}
  /\ running = ""
  /\ passed = {}
  /\ stopped = {}
  /\ finished = {}
  /\ heldWhileWanted = 0

\* A run starts and waits for the lock.
Start(who) ==
  /\ phase[who] = "Idle"
  /\ phase' = [phase EXCEPT ![who] = "Waiting"]
  /\ UNCHANGED <<holder, wanted, running, passed, stopped, finished, heldWhileWanted>>

\* A waiting land run that sees the deep run holding the lock sets its wanted mark.
Mark(who) ==
  /\ who \in Lands
  /\ phase[who] = "Waiting"
  /\ holder = "deep"
  /\ who \notin wanted
  /\ wanted' = wanted \cup {who}
  /\ UNCHANGED <<holder, phase, running, passed, stopped, finished, heldWhileWanted>>

\* A waiting land run takes the free lock and clears its mark.
LandTakes(who) ==
  /\ who \in Lands
  /\ phase[who] = "Waiting"
  /\ holder = ""
  /\ holder' = who
  /\ phase' = [phase EXCEPT ![who] = "Holding"]
  /\ wanted' = wanted \ {who}
  /\ UNCHANGED <<running, passed, stopped, finished, heldWhileWanted>>

\* A land run ends and releases the lock.
LandEnds(who) ==
  /\ who \in Lands
  /\ phase[who] = "Holding"
  /\ holder = who
  /\ holder' = ""
  /\ phase' = [phase EXCEPT ![who] = "Done"]
  /\ UNCHANGED <<wanted, running, passed, stopped, finished, heldWhileWanted>>

\* The deep run takes the free lock, only while no live mark is set.
DeepTakes ==
  /\ phase["deep"] = "Waiting"
  /\ holder = ""
  /\ LiveWanted = {}
  /\ holder' = "deep"
  /\ phase' = [phase EXCEPT !["deep"] = "Holding"]
  /\ heldWhileWanted' = 0
  /\ UNCHANGED <<wanted, running, passed, stopped, finished>>

\* The deep run starts an owed file, guarded against live wanted marks when CheckYieldGuard = TRUE.
DeepStartsFile(file) ==
  /\ phase["deep"] = "Holding"
  /\ holder = "deep"
  /\ running = ""
  /\ (CheckYieldGuard => LiveWanted = {})
  /\ file \in Files \ passed
  /\ running' = file
  /\ stopped' = stopped \ {file}
  /\ heldWhileWanted' = IF CheckYieldGuard \/ LiveWanted = {} THEN heldWhileWanted ELSE BumpHeld
  /\ UNCHANGED <<holder, phase, wanted, passed, finished>>

\* The running file ends green: it gets its pass, written under the lock.
DeepFileEnds ==
  /\ phase["deep"] = "Holding"
  /\ holder = "deep"
  /\ running # ""
  /\ passed' = passed \cup {running}
  /\ finished' = finished \cup {running}
  /\ running' = ""
  /\ heldWhileWanted' = IF LiveWanted = {} THEN heldWhileWanted ELSE BumpHeld
  /\ UNCHANGED <<holder, phase, wanted, stopped>>

\* With a live mark set, the deep run stops its file (it stays owed).
DeepStops ==
  /\ phase["deep"] = "Holding"
  /\ holder = "deep"
  /\ running # ""
  /\ LiveWanted # {}
  /\ stopped' = stopped \cup {running}
  /\ running' = ""
  /\ heldWhileWanted' = BumpHeld
  /\ UNCHANGED <<holder, phase, wanted, passed, finished>>

\* With a live mark set and no file running, the deep run releases the lock and waits again.
DeepYields ==
  /\ phase["deep"] = "Holding"
  /\ holder = "deep"
  /\ running = ""
  /\ LiveWanted # {}
  /\ holder' = ""
  /\ phase' = [phase EXCEPT !["deep"] = "Waiting"]
  /\ heldWhileWanted' = 0
  /\ UNCHANGED <<wanted, running, passed, stopped, finished>>

\* The deep run has nothing left and ends.
DeepEnds ==
  /\ phase["deep"] = "Holding"
  /\ holder = "deep"
  /\ running = ""
  /\ Files \ passed = {}
  /\ holder' = ""
  /\ phase' = [phase EXCEPT !["deep"] = "Done"]
  /\ heldWhileWanted' = 0
  /\ UNCHANGED <<wanted, running, passed, stopped, finished>>

\* Any live run dies at any moment: the kernel frees its lock, its file is cut, its mark becomes dead.
Dies(who) ==
  /\ phase[who] # "Dead"
  /\ phase[who] # "Done"
  /\ phase' = [phase EXCEPT ![who] = "Dead"]
  /\ holder' = IF holder = who THEN "" ELSE holder
  /\ running' = IF who = "deep" THEN "" ELSE running
  /\ stopped' = IF who = "deep" /\ running # "" THEN stopped \cup {running} ELSE stopped
  /\ heldWhileWanted' = IF who = "deep" THEN 0 ELSE heldWhileWanted
  /\ UNCHANGED <<wanted, passed, finished>>

Next ==
  \/ \E who \in Runs : Start(who) \/ Mark(who) \/ LandTakes(who) \/ LandEnds(who) \/ Dies(who)
  \/ DeepTakes
  \/ \E file \in Files : DeepStartsFile(file)
  \/ DeepFileEnds
  \/ DeepStops
  \/ DeepYields
  \/ DeepEnds

Spec == Init /\ [][Next]_vars

\* The holder is in its Holding phase, and no one else is.
OneHolder == \A who \in Runs : (phase[who] = "Holding") <=> (holder = who)

\* A file runs only under the deep run's lock.
RunsUnderLock == (running = "") \/ (holder = "deep")

\* A pass is only ever for a file whose run ended green.
PassesAreFinished == passed \subseteq finished

\* The file running now has no stop recorded for this attempt.
RunningNotStopped == (running = "") \/ (running \notin stopped)

\* Once a live mark is set, the deep run gives the lock up within YieldBound of its own steps.
YieldsSoon == heldWhileWanted <= YieldBound

Safe == OneHolder /\ RunsUnderLock /\ PassesAreFinished /\ RunningNotStopped /\ YieldsSoon
================================================================================
