------------------------------- MODULE LandSteps -------------------------------
(*
 * The push at the end of a land (mods/work/run.ts, model.ts attempt): a land
 * merges its units onto main as it is when it starts, checks that commit, and
 * pushes that same commit. Two lands may run at once (a batch's run and a land
 * the work tool makes, or two hosts), either may crash between any two steps and
 * start again, and another push may land something else ("x") on main.
 *
 * The push is git's plain push, a compare-and-swap on main (Mutant "force"
 * overwrites): a main that moved refuses it, and the land merges again on main
 * as it is now. MergeQueue.tla holds which units a run takes and what it records.
 *
 * Check: bun scripts/spec.ts mods/orchestrate/LandSteps.tla
 *
 * @reads mods/work/run.ts mods/work/model.ts mods/work/process/landing.ts
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Lands,
  MaxAttempts,
  Mutant

VARIABLES
  main,      \* what main holds: lands' units, and "x" once another push landed it
  base,      \* land -> main as its attempt merged onto it
  pc,        \* land -> "idle" | "check" | "push" | "done" | "moved" | "crashed"
  attempts,  \* land -> attempts started
  verified,  \* the contents main may hold: its own at first, each one a land checked, each one another push made
  foreign    \* whether "x" was pushed

vars == <<main, base, pc, attempts, verified, foreign>>

TypeOK ==
  /\ main \in SUBSET (Lands \cup {"x"})
  /\ base \in [Lands -> SUBSET (Lands \cup {"x"})]
  /\ pc \in [Lands -> {"idle", "check", "push", "done", "moved", "crashed"}]
  /\ attempts \in [Lands -> 0..MaxAttempts]
  /\ verified \in SUBSET (SUBSET (Lands \cup {"x"}))
  /\ foreign \in BOOLEAN

Init ==
  /\ main = {}
  /\ base = [l \in Lands |-> {}]
  /\ pc = [l \in Lands |-> "idle"]
  /\ attempts = [l \in Lands |-> 0]
  /\ verified = {{}}
  /\ foreign = FALSE

\* An attempt starts (again) on main as it is now. A land main holds already is done: it only records it.
Start(l) ==
  /\ pc[l] \in {"idle", "moved", "crashed"}
  /\ attempts[l] < MaxAttempts
  /\ pc' = [pc EXCEPT ![l] = IF l \in main THEN "done" ELSE "check"]
  /\ base' = [base EXCEPT ![l] = main]
  /\ attempts' = [attempts EXCEPT ![l] = @ + 1]
  /\ UNCHANGED <<main, verified, foreign>>

\* Every line is green on the merged commit: that content may be main's.
Check(l) ==
  /\ pc[l] = "check"
  /\ pc' = [pc EXCEPT ![l] = "push"]
  /\ verified' = verified \cup {base[l] \cup {l}}
  /\ UNCHANGED <<main, base, attempts, foreign>>

\* The push: main from the attempt's base to the commit it checked; a main that moved refuses it.
Push(l) ==
  /\ pc[l] = "push"
  /\ IF main = base[l] \/ Mutant = "force"
       THEN /\ main' = base[l] \cup {l} /\ pc' = [pc EXCEPT ![l] = "done"]
       ELSE /\ UNCHANGED main /\ pc' = [pc EXCEPT ![l] = "moved"]
  /\ UNCHANGED <<base, attempts, verified, foreign>>

\* The land's process dies between two steps, or after its push and before its record.
Crash(l) ==
  /\ pc[l] \in {"check", "push", "done"}
  /\ pc' = [pc EXCEPT ![l] = "crashed"]
  /\ UNCHANGED <<main, base, attempts, verified, foreign>>

\* Another push lands something else on main, once.
Foreign ==
  /\ ~foreign
  /\ foreign' = TRUE
  /\ main' = main \cup {"x"}
  /\ verified' = verified \cup {main \cup {"x"}}
  /\ UNCHANGED <<base, pc, attempts>>

Next ==
  \/ \E l \in Lands : Start(l) \/ Check(l) \/ Push(l) \/ Crash(l)
  \/ Foreign

Spec == Init /\ [][Next]_vars

\* What another push landed stays on main.
NoClobber == foreign => "x" \in main

\* Main holds only what a land checked whole, or what another push made of it.
MainVerified == main \in verified

\* A land that ended done has its units on main.
DoneIsOnMain == \A l \in Lands : pc[l] = "done" => l \in main

\* Witnesses, to see that the good runs are reached.
BothDoneNeverSeen == ~(\A l \in Lands : pc[l] = "done")
RecoveredNeverSeen == ~(\E l \in Lands : pc[l] = "done" /\ attempts[l] = 2)
=============================================================================
