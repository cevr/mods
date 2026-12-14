------------------------------- MODULE LandSteps -------------------------------
(*
 * A land's steps over one verified batch (repositories.ts toCandidates, the rift
 * plugin's land): each unit's lane moves forward to the batch's candidate C
 * (MainLine.advance, a fast-forward in the lane), the merge check runs, and the
 * push moves main from the batch's base M to C. Two lands of the batch may run
 * at once (two roots, or a land started again while one still runs), either may
 * crash between any two steps and start again, another push may land something
 * else (X) on main, and a lane's index lock may be held by a running git or left
 * stale by one that stopped.
 *
 * A move is judged by the lane's head after it, not by git's exit: a git that
 * moved the ref and then failed has moved the lane (Mutant "exit" judges by the
 * exit). A refusal names every lane its attempt moved (Mutant "silent" names
 * none) and, for a lane a lock stopped, the lock (Mutant "unnamed" does not).
 * The push is git's plain push, a compare-and-swap on main (Mutant "force"
 * overwrites).
 *
 * Check: bun scripts/spec.ts mods/orchestrate/LandSteps.tla
 *
 * @reads mods/orchestrate/repositories.ts mods/orchestrate/git/main-line.ts
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Lands,
  Units,
  MaxAttempts,
  Mutant

VARIABLES
  lane,      \* unit -> "h" (its own head) | "C" (the candidate)
  lock,      \* unit -> "none" | "held" (a running git) | "stale" (left by one that stopped)
  main,      \* "M" (the batch's base) | "C" | "X" (someone else's push)
  pc,        \* land -> "idle" | "moving" | "push" | "done" | "refused" | "crashed"
  moved,     \* land -> the lanes this attempt moved
  reported,  \* land -> the lanes its refusal names as moved
  refusedAt, \* land -> where the lane it refused on stood: "h" | "C" | "none"
  named,     \* land -> whether its refusal named the lock that stopped it
  attempts,  \* land -> attempts started
  foreign    \* whether X was pushed

vars == <<lane, lock, main, pc, moved, reported, refusedAt, named, attempts, foreign>>

TypeOK ==
  /\ lane \in [Units -> {"h", "C"}]
  /\ lock \in [Units -> {"none", "held", "stale"}]
  /\ main \in {"M", "C", "X"}
  /\ pc \in [Lands -> {"idle", "moving", "push", "done", "refused", "crashed"}]
  /\ moved \in [Lands -> SUBSET Units]
  /\ reported \in [Lands -> SUBSET Units]
  /\ refusedAt \in [Lands -> {"h", "C", "none"}]
  /\ named \in [Lands -> BOOLEAN]
  /\ attempts \in [Lands -> 0..MaxAttempts]
  /\ foreign \in BOOLEAN

Init ==
  /\ lane = [u \in Units |-> "h"]
  /\ lock \in [Units -> {"none", "stale"}]
  /\ main = "M"
  /\ pc = [l \in Lands |-> "idle"]
  /\ moved = [l \in Lands |-> {}]
  /\ reported = [l \in Lands |-> {}]
  /\ refusedAt = [l \in Lands |-> "none"]
  /\ named = [l \in Lands |-> FALSE]
  /\ attempts = [l \in Lands |-> 0]
  /\ foreign = FALSE

\* A land starts (again): a lane already at C is not moved again.
Start(l) ==
  /\ pc[l] \in {"idle", "refused", "crashed"}
  /\ attempts[l] < MaxAttempts
  /\ pc' = [pc EXCEPT ![l] = "moving"]
  /\ moved' = [moved EXCEPT ![l] = {}]
  /\ reported' = [reported EXCEPT ![l] = {}]
  /\ refusedAt' = [refusedAt EXCEPT ![l] = "none"]
  /\ named' = [named EXCEPT ![l] = FALSE]
  /\ attempts' = [attempts EXCEPT ![l] = @ + 1]
  /\ UNCHANGED <<lane, lock, main, foreign>>

Refuse(l, at, lockNamed) ==
  /\ pc' = [pc EXCEPT ![l] = "refused"]
  /\ refusedAt' = [refusedAt EXCEPT ![l] = at]
  /\ named' = [named EXCEPT ![l] = lockNamed]
  /\ reported' = [reported EXCEPT ![l] = IF Mutant = "silent" THEN {} ELSE moved[l]]

\* The move goes through: the lane is at C, by this land.
MoveOk(l, u) ==
  /\ pc[l] = "moving" /\ lane[u] = "h" /\ lock[u] = "none"
  /\ lane' = [lane EXCEPT ![u] = "C"]
  /\ moved' = [moved EXCEPT ![l] = @ \cup {u}]
  /\ UNCHANGED <<lock, main, pc, reported, refusedAt, named, attempts, foreign>>

\* Git moved the ref, then failed (exit not 0): the lane is at C all the same.
MoveThenFail(l, u) ==
  /\ pc[l] = "moving" /\ lane[u] = "h" /\ lock[u] = "none"
  /\ lane' = [lane EXCEPT ![u] = "C"]
  /\ IF Mutant = "exit"
       THEN /\ moved' = [moved EXCEPT ![l] = @ \cup {u}]
            /\ pc' = [pc EXCEPT ![l] = "refused"]
            /\ refusedAt' = [refusedAt EXCEPT ![l] = "C"]
            /\ named' = [named EXCEPT ![l] = FALSE]
            /\ reported' = [reported EXCEPT ![l] = moved[l] \cup {u}]
       ELSE /\ moved' = [moved EXCEPT ![l] = @ \cup {u}] /\ UNCHANGED <<pc, reported, refusedAt, named>>
  /\ UNCHANGED <<lock, main, attempts, foreign>>

\* A lock in the way: git refuses to start, the lane stays; the refusal says git's words and names the lock.
MoveLocked(l, u) ==
  /\ pc[l] = "moving" /\ lane[u] = "h" /\ lock[u] # "none"
  /\ Refuse(l, lane[u], Mutant # "unnamed")
  /\ UNCHANGED <<lane, lock, main, moved, attempts, foreign>>

\* Every lane at C: on to the merge check and the push. A main that moved elsewhere refuses, naming verify.
Moved(l) ==
  /\ pc[l] = "moving" /\ \A u \in Units : lane[u] = "C"
  /\ IF main = "X"
       THEN /\ Refuse(l, "none", FALSE) /\ UNCHANGED <<moved>>
       ELSE /\ pc' = [pc EXCEPT ![l] = "push"] /\ UNCHANGED <<moved, reported, refusedAt, named>>
  /\ UNCHANGED <<lane, lock, main, attempts, foreign>>

\* The push: main from M to C, or nothing when another land pushed C first; a main at X refuses it.
Push(l) ==
  /\ pc[l] = "push"
  /\ CASE Mutant = "force" -> main' = "C" /\ pc' = [pc EXCEPT ![l] = "done"] /\ UNCHANGED <<reported, refusedAt, named>>
       [] main \in {"M", "C"} -> main' = "C" /\ pc' = [pc EXCEPT ![l] = "done"] /\ UNCHANGED <<reported, refusedAt, named>>
       [] OTHER -> Refuse(l, "none", FALSE) /\ UNCHANGED <<main>>
  /\ UNCHANGED <<lane, lock, moved, attempts, foreign>>

\* The land's process dies between two steps: what it moved stays moved.
Crash(l) ==
  /\ pc[l] \in {"moving", "push"}
  /\ pc' = [pc EXCEPT ![l] = "crashed"]
  /\ UNCHANGED <<lane, lock, main, moved, reported, refusedAt, named, attempts, foreign>>

\* Someone else lands X while main is still the batch's base.
Foreign ==
  /\ main = "M" /\ ~foreign
  /\ main' = "X" /\ foreign' = TRUE
  /\ UNCHANGED <<lane, lock, pc, moved, reported, refusedAt, named, attempts>>

\* A running git takes a lane's lock and lets it go; the owner clears a stale one with the command the refusal named.
Take(u) == lock[u] = "none" /\ lock' = [lock EXCEPT ![u] = "held"] /\ UNCHANGED <<lane, main, pc, moved, reported, refusedAt, named, attempts, foreign>>
Release(u) == lock[u] \in {"held", "stale"} /\ lock' = [lock EXCEPT ![u] = "none"] /\ UNCHANGED <<lane, main, pc, moved, reported, refusedAt, named, attempts, foreign>>

Next ==
  \/ \E l \in Lands : Start(l) \/ Moved(l) \/ Push(l) \/ Crash(l)
  \/ \E l \in Lands, u \in Units : MoveOk(l, u) \/ MoveThenFail(l, u) \/ MoveLocked(l, u)
  \/ Foreign
  \/ \E u \in Units : Take(u) \/ Release(u)

Spec == Init /\ [][Next]_vars

\* A land never refuses on its own move: the lane it stopped at was not at the candidate.
NoRefusalOnOwnMove == \A l \in Lands : pc[l] = "refused" => refusedAt[l] # "C"

\* A refusal names every lane its attempt moved.
ReportsMoves == \A l \in Lands : pc[l] = "refused" => reported[l] = moved[l]

\* A refusal at a lane that did not move names the lock that stopped it.
LockNamed == \A l \in Lands : (pc[l] = "refused" /\ refusedAt[l] = "h") => named[l]

\* Someone else's push is never overwritten.
NoClobber == foreign => main = "X"

\* Main holds only the base, the verified candidate, or the other push.
MainVerified == main = "C" => \A u \in Units : lane[u] = "C"

\* Witness: two lands' steps interleave and both end done (the second's push finds C already there).
BothDoneNeverSeen == ~(\A l \in Lands : pc[l] = "done")

\* Witness: a land crashed after a move, and a later attempt pushed C.
RecoveredNeverSeen == ~(\E l \in Lands : pc[l] = "done" /\ attempts[l] > 1)
=============================================================================
