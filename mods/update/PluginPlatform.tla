----------------------------- MODULE PluginPlatform -----------------------------
(*
 * Fork/plugin-tree pair compatibility across staging, handoff and rollback
 * (mods/update/process/pin.ts PLATFORM_FLOOR, requireFloor; builder.ts
 * treeStageCommand; model.ts rollBackTree).
 *
 * Consumer plugin trees rely on the host's FileSystem, Path and
 * ChildProcessSpawner, which only a fork with the floor commit F in its history
 * provides. Staging runs the target tree's own daily, so the guard that runs is
 * the target tree's: an old tree has none (and needs none), while the floor tree
 * and every consumer tree require a fork at or past F. Handoff promotes staged
 * to current and moves current to prior; rollback restores current from prior
 * without staging or building.
 *
 * Check: bun scripts/spec.ts mods/update/PluginPlatform.tla
 *
 * @reads mods/update/process/pin.ts mods/update/process/builder.ts mods/update/model.ts
 *)
EXTENDS FiniteSets

CONSTANTS
  Hosts,
  WithGuard

VARIABLE machines

vars == <<machines>>

\* pre: ancestor of F; floor: F itself; after: descendant of F; divergent: branch without F.
Forks == {"pre", "floor", "after", "divergent"}
\* old: tree before the floor unit; floorTree: the floor unit's tree; consumer: tree whose plugins need the platform.
Trees == {"old", "floorTree", "consumer"}
Builds == [tree: Trees, fork: Forks]
OldPair == [tree |-> "old", fork |-> "pre"]

Platform(fork) == fork = "floor" \/ fork = "after"
Needs(tree) == tree = "consumer"
Guarded(tree) == tree # "old"
Compatible(b) == ~Needs(b.tree) \/ Platform(b.fork)
Admits(b, withGuard) == ~(withGuard /\ Guarded(b.tree)) \/ Platform(b.fork)

TypeOK ==
  machines \in [Hosts -> [current: Builds, prior: Builds, staged: Builds]]

Init ==
  machines = [h \in Hosts |-> [current |-> OldPair, prior |-> OldPair, staged |-> OldPair]]

\* A refused stage changes nothing: no record, no launcher, no staged build.
Stage(h, b) ==
  /\ Admits(b, WithGuard)
  /\ machines' = [machines EXCEPT ![h].staged = b]

Handoff(h) ==
  LET m == machines[h]
  IN machines' = [machines EXCEPT ![h].current = m.staged, ![h].prior = m.current]

\* A record write back to the prior build: nothing is staged or built, so no guard runs.
Rollback(h) ==
  LET m == machines[h]
  IN machines' = [machines EXCEPT ![h].current = m.prior]

Next ==
  \E h \in Hosts :
    \/ \E b \in Builds : Stage(h, b)
    \/ Handoff(h)
    \/ Rollback(h)

Spec == Init /\ [][Next]_vars

NoBadPair ==
  \A h \in Hosts : Compatible(machines[h].current)

ValidBuildSlots ==
  \A h \in Hosts :
    /\ Compatible(machines[h].current)
    /\ Compatible(machines[h].prior)
    /\ Compatible(machines[h].staged)

\* Restaging the old pair is never refused, and the floor tree refuses a fork below the floor.
OldPairAdmitted ==
  /\ Admits(OldPair, TRUE)
  /\ ~Admits([tree |-> "floorTree", fork |-> "pre"], TRUE)

Safe == NoBadPair /\ ValidBuildSlots /\ OldPairAdmitted
================================================================================
