------------------------------ MODULE TimerRest ------------------------------
(*
 * One open cell's clocks (mods/kernel/worker/workers.ts, the waiting clock and the compute clock): its code
 * computes ("run"), rests on its timers ("rest"), or waits on its calls ("wait"); each call is idle, in flight,
 * a handle past its hold (live until its work ends), or ended; one timer is armed and rings.
 *
 * The law (spec "How a cell ends"; kernel description "30 s of compute per call, paused while tool calls run"):
 *   - compute is charged only while the cell's code runs, with no call in flight;
 *   - the rest's clock runs only while the cell rests AND nothing it started is in flight or live, and it is the
 *     cell's own: what its calls waited is not charged to it;
 *   - a cut for "timer" comes exactly when that clock reaches the bound, never before, never after.
 * Every interleaving of call end, hold passing, handle end and timer ring is explored.
 *
 * Mutant "main" is the host at ef90834c: one waiting clock, started when a call is made and left running while the
 * cell rests beside it, stopped at the hold and resumed at the handle's end with what is left. It cuts a 90 s timer
 * beside a 20 s fetch at hold + (end - hold) + (bound - hold): 40 s where the law gives 50 s.
 *
 * Check: bun scripts/spec.ts mods/kernel/TimerRest.tla
 * Conformance: mods/kernel/worker/workers.test.ts and cmd/kernel/server.test.ts "timer-rest-accounting"
 *
 * @reads mods/kernel/worker/workers.ts
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Calls,   \* the calls the cell may make
  Bound,   \* the waiting bound, in ticks: the calls' wait, and the rest's
  Limit,   \* the compute limit, in ticks
  Mutant   \* "none" (the design) or "main" (the host at ef90834c)

VARIABLES
  code,      \* "run" | "rest" | "wait" | "done": the cell's code
  call,      \* [Calls -> {"idle", "flight", "handle", "ended"}]
  timer,     \* "none" | "armed" | "rang"
  cut,       \* "none" | "timer" | "compute"
  clock,     \* the host's waiting clock: "off" | "calls" | "rest" (main: "on" in place of either)
  waitUsed,  \* the host's charge to the calls' wait
  restUsed,  \* the host's charge to the rest's wait (main: the one shared clock, equal to waitUsed)
  compute,   \* the host's charge to compute
  rested,    \* the law's rest clock: ticks resting with nothing in flight or live
  wrongCompute \* the law's witness: compute charged in a tick the code did not run

vars == <<code, call, timer, cut, clock, waitUsed, restUsed, compute, rested, wrongCompute>>

InFlight == {c \in Calls : call[c] = "flight"}
Live == {c \in Calls : call[c] = "handle"}
Open == code # "done" /\ cut = "none"

\* The law's state: the cell rests and nothing it started may end the wait.
PureRest == code = "rest" /\ InFlight = {} /\ Live = {}
\* The host charges compute while the code runs and no call is in flight.
ComputeOn == code = "run" /\ InFlight = {}

\* The design: after every event the clock is what the state wants, so it never lags an event.
Want ==
  IF code = "rest" THEN (IF InFlight = {} /\ Live = {} THEN "rest" ELSE "off")
  ELSE IF code \in {"run", "wait"} /\ InFlight # {} THEN "calls"
  ELSE "off"

\* main's handlers (ef90834c), each from the clock it found: register starts it with the first call; a rest starts
\* it only with nothing in flight and no handle live; the last call's answer stops it unless the cell rests with no
\* handle live; a hold stops it (a handle is live); a handle's end starts it once the cell rests with nothing left.
MainRegister(first) == IF first THEN "on" ELSE clock
MainRest == IF InFlight # {} THEN clock ELSE IF Live = {} THEN "on" ELSE clock
MainWake == IF InFlight # {} THEN clock ELSE "off"

TypeOK ==
  /\ code \in {"run", "rest", "wait", "done"}
  /\ call \in [Calls -> {"idle", "flight", "handle", "ended"}]
  /\ timer \in {"none", "armed", "rang"}
  /\ cut \in {"none", "timer", "compute"}
  /\ clock \in {"off", "calls", "rest", "on"}
  /\ waitUsed \in 0..Bound /\ restUsed \in 0..Bound /\ compute \in 0..Limit
  /\ rested \in 0..(Bound + 1)
  /\ wrongCompute \in BOOLEAN

Init ==
  /\ code = "run" /\ call = [c \in Calls |-> "idle"] /\ timer = "none" /\ cut = "none"
  /\ clock = "off" /\ waitUsed = 0 /\ restUsed = 0 /\ compute = 0 /\ rested = 0 /\ wrongCompute = FALSE

\* After an event in the design, the clock follows the state (computed on the primed state).
Follow(next) == IF Mutant = "none" THEN next ELSE clock

\* ---- the cell's code ----

Register(c) ==
  /\ Open /\ code = "run" /\ call[c] = "idle"
  /\ call' = [call EXCEPT ![c] = "flight"]
  /\ clock' = IF Mutant = "none"
                THEN (IF InFlight = {} THEN "calls" ELSE Want)
                ELSE MainRegister(InFlight = {})
  /\ UNCHANGED <<code, timer, cut, waitUsed, restUsed, compute, rested, wrongCompute>>

Arm ==
  /\ Open /\ code = "run" /\ timer = "none"
  /\ timer' = "armed"
  /\ UNCHANGED <<code, call, cut, clock, waitUsed, restUsed, compute, rested, wrongCompute>>

\* Idle with a timer armed: the worker tells "resting".
Rest ==
  /\ Open /\ code = "run" /\ timer = "armed"
  /\ code' = "rest"
  /\ clock' = IF Mutant = "none"
                THEN (IF InFlight = {} /\ Live = {} THEN "rest" ELSE "off")
                ELSE MainRest
  /\ UNCHANGED <<call, timer, cut, waitUsed, restUsed, compute, rested, wrongCompute>>

\* Idle on its calls alone.
Await ==
  /\ Open /\ code = "run" /\ timer # "armed" /\ InFlight # {}
  /\ code' = "wait"
  /\ UNCHANGED <<call, timer, cut, clock, waitUsed, restUsed, compute, rested, wrongCompute>>

Finish ==
  /\ Open /\ code = "run"
  /\ code' = "done" /\ clock' = "off"
  /\ UNCHANGED <<call, timer, cut, waitUsed, restUsed, compute, rested, wrongCompute>>

\* ---- the events ----

Ring ==
  /\ Open /\ timer = "armed"
  /\ timer' = "rang"
  /\ code' = IF code = "rest" THEN "run" ELSE code
  /\ clock' = IF code # "rest" THEN clock
              ELSE IF Mutant = "none" THEN (IF InFlight # {} THEN "calls" ELSE "off")
              ELSE MainWake
  /\ UNCHANGED <<call, cut, waitUsed, restUsed, compute, rested, wrongCompute>>

\* A call answers inside its hold. A cell waiting on its calls alone runs once none is in flight.
Answer(c) ==
  /\ Open /\ call[c] = "flight"
  /\ call' = [call EXCEPT ![c] = "ended"]
  /\ LET left == InFlight \ {c}
         code2 == IF code = "wait" /\ left = {} THEN "run" ELSE code
     IN /\ code' = code2
        /\ clock' = IF Mutant = "none"
                      THEN (IF code2 = "rest" THEN (IF left = {} /\ Live = {} THEN "rest" ELSE "off")
                            ELSE IF left # {} THEN "calls" ELSE "off")
                      ELSE IF left # {} THEN clock
                      ELSE IF code2 = "rest" /\ Live = {} THEN clock ELSE "off"
  /\ UNCHANGED <<timer, cut, waitUsed, restUsed, compute, rested, wrongCompute>>

\* A call passes its hold and runs on as a handle, live until its work ends. A cell waiting on it runs (StillRunning).
Hold(c) ==
  /\ Open /\ call[c] = "flight"
  /\ call' = [call EXCEPT ![c] = "handle"]
  /\ LET left == InFlight \ {c}
         code2 == IF code = "wait" /\ left = {} THEN "run" ELSE code
     IN /\ code' = code2
        /\ clock' = IF Mutant = "none"
                      THEN (IF code2 = "rest" THEN "off" ELSE IF left # {} THEN "calls" ELSE "off")
                      ELSE IF left # {} THEN clock ELSE "off"
  /\ UNCHANGED <<timer, cut, waitUsed, restUsed, compute, rested, wrongCompute>>

HandleEnd(c) ==
  /\ Open /\ call[c] = "handle"
  /\ call' = [call EXCEPT ![c] = "ended"]
  /\ LET live == Live \ {c}
     IN clock' = IF code = "rest" /\ InFlight = {} /\ live = {}
                   THEN (IF Mutant = "none" THEN "rest" ELSE "on")
                   ELSE clock
  /\ UNCHANGED <<code, timer, cut, waitUsed, restUsed, compute, rested, wrongCompute>>

\* ---- time and the cuts ----

\* A clock at its bound acts at once: no tick passes it.
RestDue == IF Mutant = "none" THEN clock = "rest" /\ restUsed = Bound ELSE clock = "on" /\ waitUsed = Bound /\ InFlight = {}
\* The calls' wait at its bound: each call in flight passes its hold now (it was told what was left).
HoldDue == IF Mutant = "none" THEN clock = "calls" /\ waitUsed = Bound ELSE clock = "on" /\ waitUsed = Bound /\ InFlight # {}
ComputeDue == compute = Limit

Tick ==
  /\ Open /\ ~RestDue /\ ~HoldDue /\ ~ComputeDue
  /\ compute' = IF ComputeOn THEN compute + 1 ELSE compute
  /\ wrongCompute' = (wrongCompute \/ (ComputeOn /\ code # "run"))
  /\ rested' = IF PureRest THEN rested + 1 ELSE rested
  /\ IF Mutant = "none"
       THEN /\ waitUsed' = IF clock = "calls" THEN waitUsed + 1 ELSE waitUsed
            /\ restUsed' = IF clock = "rest" THEN restUsed + 1 ELSE restUsed
       ELSE /\ waitUsed' = IF clock = "on" THEN waitUsed + 1 ELSE waitUsed
            /\ restUsed' = waitUsed'
  /\ UNCHANGED <<code, call, timer, cut, clock>>

CutTimer ==
  /\ Open /\ RestDue
  /\ cut' = "timer" /\ clock' = "off"
  /\ UNCHANGED <<code, call, timer, waitUsed, restUsed, compute, rested, wrongCompute>>

CutCompute ==
  /\ Open /\ ComputeDue /\ ~RestDue
  /\ cut' = "compute" /\ clock' = "off"
  /\ UNCHANGED <<code, call, timer, waitUsed, restUsed, compute, rested, wrongCompute>>

Next ==
  \/ \E c \in Calls : Register(c) \/ Answer(c) \/ Hold(c) \/ HandleEnd(c)
  \/ Arm \/ Rest \/ Await \/ Finish \/ Ring \/ Tick \/ CutTimer \/ CutCompute

Spec == Init /\ [][Next]_vars

\* ---- the law ----

\* Compute is charged only while the cell's code runs.
ComputeOnlyWhileRunning == ~wrongCompute

\* The rest's clock runs exactly while the cell rests with nothing it started in flight or live.
RestClockExact == Open => ((clock \in {"rest", "on"} /\ code = "rest") <=> PureRest)

\* A cut for "timer" comes exactly when the rest's clock reaches the bound: never before it ...
TimerCutAtBound == cut = "timer" => rested = Bound /\ PureRest
\* ... and never after: no rest outlasts the bound uncut.
NoRestPastBound == rested <= Bound

\* A resting cell is never cut while something it started may still end the wait (a compute cut aside).
NoCutWhileStarted == (cut = "timer") => (InFlight = {} /\ Live = {})
=============================================================================
