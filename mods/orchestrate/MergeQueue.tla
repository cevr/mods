------------------------------ MODULE MergeQueue ------------------------------
(*
 * One constrained host's merge queue: a landing and a verification run are the
 * same run. Units hand back at any time and wait; what waits is one batch once
 * Count units wait or the first has waited Window, whichever first, and the host
 * is free. One run takes it: it merges the units' heads onto main's head, runs
 * every line once (the merge check's and the verification's lines are one list),
 * and moves main by a fast-forward to the very head the lines were green on.
 * Nothing verifies after it.
 *
 * A unit that does not merge, or that a red line is blamed on, falls out with
 * that line's name; the rest is merged again without it and its lines run on
 * that new head (a line whose inputs did not change may answer from its receipt:
 * the same green). A red line no unit can be blamed for sends the whole batch
 * back with it. A unit that fell out is its worker's next round. A hand-back
 * during a run waits for the next batch.
 *
 * The faults: a runner stops between any two steps (its lock goes with it, the
 * batch stays on the ledger, and the next taker goes on with that batch: what
 * main already holds it only records), and another host's green run moves main.
 * The push and the ledger's record of it are two steps. Git's own compare and
 * swap at the push is LandSteps.tla's.
 *
 * Mutants: "partial" lands the rest on the lines of the head that still held the
 * unit that fell out; "noLock" starts a run beside another; "requeue" and
 * "dropBatch" put the batch back in the queue, or forget it, at a stop;
 * "blindResume" pushes again what main already holds; "joinsRun" adds a hand-back
 * to the batch being run; "callLands" is the order before this queue, a land that
 * is a call of its own beside the run; "noWindow" closes a batch by count alone.
 *
 * Check: bun scripts/spec.ts mods/orchestrate/MergeQueue.tla
 *
 * @reads mods/orchestrate/tools.ts mods/orchestrate/repositories.ts mods/work/model.ts
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Units,
  Lines,      \* every line of a run: the merge check's and the units' own laws, one list
  Runners,    \* who may start a run on this host: each root's plugin, before and after a restart
  Count,      \* a batch closes once this many units wait,
  Window,     \* or once the first has waited this many ticks
  MaxRounds,
  MaxStops,
  Mutant

VARIABLES
  unit,     \* unit -> "working" | "queued" | "landed", as the ledger says
  round,    \* unit -> hand-backs so far
  fell,     \* unit -> the line it last fell out with, "none" before one
  by,       \* unit -> who decided its last outcome: "none" | "run" | "call"
  waiting,  \* the open batch: units handed back since the last close
  age,      \* ticks since the first of them came
  batch,    \* the closed batch, kept on the ledger until its run's outcome is recorded
  main,     \* what main holds: units, and "x" for another host's push
  proof,    \* the head a green run covered when main last moved
  pushes,   \* unit -> how many pushes carried it
  pc,       \* runner -> "idle" | "merging" | "lines" | "pushed"
  base,     \* runner -> main as it merged onto it
  merged,   \* runner -> the units in its candidate
  tested,   \* runner -> the head its lines run on
  green,    \* runner -> the lines green on it
  stops,
  foreign   \* whether the other host pushed

ledger == <<unit, round, fell, by>>
queue == <<waiting, age, batch>>
line == <<main, proof, pushes>>
runner == <<pc, base, merged, tested, green>>
vars == <<ledger, queue, line, runner, stops, foreign>>

Heads == SUBSET (Units \cup {"x"})

TypeOK ==
  /\ unit \in [Units -> {"working", "queued", "landed"}]
  /\ round \in [Units -> 0..MaxRounds]
  /\ fell \in [Units -> Lines \cup {"none", "conflict"}]
  /\ by \in [Units -> {"none", "run", "call"}]
  /\ waiting \subseteq Units /\ batch \subseteq Units
  /\ age \in 0..Window
  /\ main \in Heads /\ proof \in Heads
  /\ pushes \in [Units -> 0..2]
  /\ pc \in [Runners -> {"idle", "merging", "lines", "pushed"}]
  /\ base \in [Runners -> Heads] /\ tested \in [Runners -> Heads]
  /\ merged \in [Runners -> SUBSET Units]
  /\ green \in [Runners -> SUBSET Lines]
  /\ stops \in 0..MaxStops
  /\ foreign \in BOOLEAN

Init ==
  /\ unit = [u \in Units |-> "working"]
  /\ round = [u \in Units |-> 0]
  /\ fell = [u \in Units |-> "none"]
  /\ by = [u \in Units |-> "none"]
  /\ waiting = {} /\ age = 0 /\ batch = {}
  /\ main = {} /\ proof = {}
  /\ pushes = [u \in Units |-> 0]
  /\ pc = [r \in Runners |-> "idle"]
  /\ base = [r \in Runners |-> {}]
  /\ merged = [r \in Runners |-> {}]
  /\ tested = [r \in Runners |-> {}]
  /\ green = [r \in Runners |-> {}]
  /\ stops = 0
  /\ foreign = FALSE

Running == {r \in Runners : pc[r] # "idle"}

\* A worker hands its unit back, at any time: it waits, whatever runs.
HandBack(u) ==
  /\ unit[u] = "working" /\ round[u] < MaxRounds
  /\ unit' = [unit EXCEPT ![u] = "queued"]
  /\ round' = [round EXCEPT ![u] = @ + 1]
  /\ fell' = [fell EXCEPT ![u] = "none"]
  /\ by' = [by EXCEPT ![u] = "none"]
  /\ IF Mutant = "joinsRun" /\ Running # {} /\ batch # {}
       THEN batch' = batch \cup {u} /\ UNCHANGED waiting
       ELSE waiting' = waiting \cup {u} /\ UNCHANGED batch
  /\ UNCHANGED <<age, line, runner, stops, foreign>>

Tick ==
  /\ waiting # {} /\ age < Window
  /\ age' = age + 1
  /\ UNCHANGED <<ledger, waiting, batch, line, runner, stops, foreign>>

Due == waiting # {} /\ (Cardinality(waiting) >= Count \/ (age = Window /\ Mutant # "noWindow"))
Free == Running = {} \/ Mutant = "noLock"

\* The runner starts (over) on main as it is now.
Begin(r, at, held) ==
  /\ pc' = [pc EXCEPT ![r] = at]
  /\ base' = [base EXCEPT ![r] = main]
  /\ merged' = [merged EXCEPT ![r] = held]
  /\ tested' = [tested EXCEPT ![r] = {}]
  /\ green' = [green EXCEPT ![r] = {}]

\* Under the host's one lock: everything that waits is the batch.
Close(r) ==
  /\ pc[r] = "idle" /\ Free /\ batch = {} /\ Due
  /\ batch' = waiting /\ waiting' = {} /\ age' = 0
  /\ Begin(r, "merging", {})
  /\ UNCHANGED <<ledger, line, stops, foreign>>

\* A batch a stopped runner left is taken first: only recorded when main holds it, else run from its start.
Resume(r) ==
  /\ pc[r] = "idle" /\ Free /\ batch # {}
  /\ IF batch \subseteq main /\ Mutant # "blindResume" THEN Begin(r, "pushed", batch) ELSE Begin(r, "merging", {})
  /\ UNCHANGED <<ledger, queue, line, stops, foreign>>

\* Units leave the batch for their workers' next round, each with the line's name.
Fall(us, why) ==
  /\ unit' = [u \in Units |-> IF u \in us THEN "working" ELSE unit[u]]
  /\ fell' = [u \in Units |-> IF u \in us THEN why ELSE fell[u]]
  /\ by' = [u \in Units |-> IF u \in us THEN "run" ELSE by[u]]
  /\ batch' = batch \ us
  /\ UNCHANGED <<round, waiting, age, line, stops, foreign>>

\* Merge again what is left, or nothing is.
Rest(r, us) == Begin(r, IF batch \ us = {} THEN "idle" ELSE "merging", {})

Merge(r) ==
  /\ pc[r] = "merging" /\ batch # {}
  /\ pc' = [pc EXCEPT ![r] = "lines"]
  /\ merged' = [merged EXCEPT ![r] = batch]
  /\ tested' = [tested EXCEPT ![r] = base[r] \cup batch]
  /\ UNCHANGED <<ledger, queue, line, base, green, stops, foreign>>

Conflict(r, u) ==
  /\ pc[r] = "merging" /\ u \in batch
  /\ Fall({u}, "conflict") /\ Rest(r, {u})

Green(r, l) ==
  /\ pc[r] = "lines" /\ l \notin green[r]
  /\ green' = [green EXCEPT ![r] = @ \cup {l}]
  /\ UNCHANGED <<ledger, queue, line, pc, base, merged, tested, stops, foreign>>

\* A red line blamed on one unit.
RedOf(r, l, u) ==
  /\ pc[r] = "lines" /\ l \notin green[r] /\ u \in merged[r] /\ u \in batch
  /\ Fall({u}, l)
  /\ IF Mutant = "partial" /\ batch # {u}
       THEN /\ merged' = [merged EXCEPT ![r] = @ \ {u}]
            /\ green' = [green EXCEPT ![r] = @ \cup {l}]
            /\ UNCHANGED <<pc, base, tested>>
       ELSE Rest(r, {u})

\* A red line no unit can be blamed for.
RedOfNone(r, l) ==
  /\ pc[r] = "lines" /\ l \notin green[r]
  /\ Fall(batch, l) /\ Rest(r, batch)

\* Main moves only here: to the head every line was green on, or not at all when main moved meanwhile.
Push(r) ==
  /\ pc[r] = "lines" /\ green[r] = Lines
  /\ IF main = base[r]
       THEN /\ main' = base[r] \cup merged[r]
            /\ proof' = tested[r]
            /\ pushes' = [u \in Units |-> IF u \in merged[r] THEN pushes[u] + 1 ELSE pushes[u]]
            /\ pc' = [pc EXCEPT ![r] = "pushed"]
            /\ UNCHANGED <<base, merged, tested, green>>
       ELSE Begin(r, "merging", {}) /\ UNCHANGED line
  /\ UNCHANGED <<ledger, queue, stops, foreign>>

\* The ledger's record of the push: the batch is over.
Record(r) ==
  /\ pc[r] = "pushed"
  /\ unit' = [u \in Units |-> IF u \in batch THEN "landed" ELSE unit[u]]
  /\ by' = [u \in Units |-> IF u \in batch THEN "run" ELSE by[u]]
  /\ batch' = {}
  /\ Begin(r, "idle", {})
  /\ UNCHANGED <<round, fell, waiting, age, line, stops, foreign>>

\* A crash or a restart, between any two steps.
Stop(r) ==
  /\ pc[r] # "idle" /\ stops < MaxStops
  /\ stops' = stops + 1
  /\ Begin(r, "idle", {})
  /\ batch' = IF Mutant = "dropBatch" THEN {} ELSE batch
  /\ waiting' = IF Mutant = "requeue" THEN waiting \cup batch ELSE waiting
  /\ UNCHANGED <<ledger, age, line, foreign>>

Foreign ==
  /\ ~foreign /\ foreign' = TRUE
  /\ main' = main \cup {"x"} /\ proof' = proof \cup {"x"}
  /\ UNCHANGED <<ledger, queue, pushes, runner, stops>>

\* Mutant "callLands": a land that is a call of its own, beside the run.
CallLands(u) ==
  /\ Mutant = "callLands" /\ u \in batch /\ u \notin main
  /\ main' = main \cup {u}
  /\ pushes' = [pushes EXCEPT ![u] = @ + 1]
  /\ unit' = [unit EXCEPT ![u] = "landed"] /\ by' = [by EXCEPT ![u] = "call"]
  /\ batch' = batch \ {u}
  /\ UNCHANGED <<round, fell, waiting, age, proof, runner, stops, foreign>>

Step(r) ==
  \/ Close(r) \/ Resume(r) \/ Merge(r) \/ Push(r) \/ Record(r)
  \/ \E u \in Units : Conflict(r, u)
  \/ \E l \in Lines : Green(r, l) \/ RedOfNone(r, l) \/ \E u \in Units : RedOf(r, l, u)

Next ==
  \/ \E u \in Units : HandBack(u) \/ CallLands(u)
  \/ Tick
  \/ \E r \in Runners : Step(r) \/ Stop(r)
  \/ Foreign

Spec == Init /\ [][Next]_vars /\ WF_vars(Tick) /\ WF_vars(\E r \in Runners : Step(r))

\* Main never holds a head no green run covered.
MainCovered == main = proof

\* No unit is landed twice.
LandedOnce == \A u \in Units : pushes[u] <= 1

\* No unit is lost: one handed back is in a batch until it lands or falls out, a restart between or not.
NoneLost == \A u \in Units : unit[u] = "queued" <=> u \in waiting \cup batch

\* What the ledger calls landed is on main, and what is on main is landed or in the batch whose run will say so.
LandedIsOnMain ==
  /\ \A u \in Units : unit[u] = "landed" => u \in main
  /\ \A u \in Units \cap main : unit[u] = "landed" \/ u \in batch

\* At most one run per host.
OneRun == Cardinality(Running) <= 1

\* A unit is in at most one open batch.
OneBatch == waiting \cap batch = {}

\* A unit whose round is over without a land has the line it fell out with.
FalloutNamed == \A u \in Units : (unit[u] = "working" /\ round[u] > 0) => fell[u] # "none"

\* The verdict is the run's and nothing else's.
OnlyTheRunDecides == \A u \in Units : by[u] # "call" /\ ((unit[u] = "landed") => by[u] = "run")

\* Every unit handed back is landed, or fallen out with its line.
Settles == \A u \in Units : (unit[u] = "queued") ~> (unit[u] = "landed" \/ (unit[u] = "working" /\ fell[u] # "none"))

\* Witnesses, each a state the design reaches.
NeverHandedBackDuringARun == ~(Running # {} /\ waiting # {})
NeverFellWhileTheRestLanded == ~(\E u, v \in Units : unit[u] = "working" /\ fell[u] # "none" /\ unit[v] = "landed")
NeverStoppedBetweenPushAndRecord == ~(Running = {} /\ batch # {} /\ batch \subseteq main)
===============================================================================
