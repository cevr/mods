----------------------------- MODULE RetentionCache -----------------------------
(*
 * Row LV-3's part of session retention (mods/log-view/SPEC.md, section LV-3, T4; plan 7.4
 * ii): a root that holds a live unit is protected from the 30-day sweep through the
 * log-view cache. It stands beside RetentionProtection.tla, which states the same
 * protection through the ledger's step roots; the pass, the stale trees and the kept
 * reasons are that model's and are not repeated here.
 *
 * A unit's records are written into its root's log (UnitOpens, UnitCloses). The cache
 * names the roots with a live unit as of its last scan (Scan), so it can be behind the
 * log, and it can be wiped (Wipe). A retention pass over a stale tree asks orchestrate's
 * index, which reads the cache: the read first advances the cache from the log (plan 7.3:
 * "reads check cache, advance, CAS-commit"), then answers the live roots, and the pass
 * removes only a tree the answer does not name.
 *
 * LiveRootKept: no pass removes a tree whose root holds a live unit.
 *
 * The mutant: the index answers from the cache as stored, without advancing it
 * (AdvanceAtAsk = FALSE): a unit opened since the last scan, or any unit after a wipe,
 * is not in the answer, and its root's tree is removed.
 *
 * @reads mods/memory/opencode/retention.ts
 * @reads mods/orchestrate/retention-index.ts
 * @reads cmd/memory/lv3-retention.sim.test.ts
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Trees,
  AdvanceAtAsk

VARIABLES
  live,
  cached,
  old,
  removed

vars == <<live, cached, old, removed>>

TypeOK ==
  /\ live \subseteq Trees
  /\ cached \subseteq Trees
  /\ old \subseteq Trees
  /\ removed \subseteq Trees

Init ==
  /\ live = {}
  /\ cached = {}
  /\ old = {}
  /\ removed = {}

\* A root opens a unit: a record in its log, and activity in its tree.
UnitOpens(t) ==
  /\ t \notin removed /\ t \notin live
  /\ live' = live \cup {t}
  /\ old' = old \ {t}
  /\ UNCHANGED <<cached, removed>>

\* The unit lands or is closed: a record in a log, its root's or another's.
UnitCloses(t) ==
  /\ t \in live
  /\ live' = live \ {t}
  /\ UNCHANGED <<cached, old, removed>>

\* A scan brings the cache up to the log.
Scan ==
  /\ cached' = live
  /\ UNCHANGED <<live, old, removed>>

\* The cache is lost.
Wipe ==
  /\ cached' = {}
  /\ UNCHANGED <<live, old, removed>>

\* A month passes with no activity in the tree.
TreeAges(t) ==
  /\ t \notin old /\ t \notin removed
  /\ old' = old \cup {t}
  /\ UNCHANGED <<live, cached, removed>>

\* What the index answers a pass: the cache, advanced from the log first unless the mutant.
Answer == IF AdvanceAtAsk THEN live ELSE cached

\* One pass over a stale tree: removed unless the index's answer names its root.
RetentionPass(t) ==
  /\ t \in old \ removed
  /\ cached' = Answer
  /\ removed' = IF t \in Answer THEN removed ELSE removed \cup {t}
  /\ UNCHANGED <<live, old>>

Next ==
  \/ Scan
  \/ Wipe
  \/ \E t \in Trees : UnitOpens(t) \/ UnitCloses(t) \/ TreeAges(t) \/ RetentionPass(t)

Spec == Init /\ [][Next]_vars

\* T4: a pass never removes a tree whose root holds a live unit.
LiveRootKept == removed \cap live = {}

==================================================================================
