-------------------------------- MODULE KeptBindings --------------------------------
(*
 * A session's bindings in its worker's own file (worker/kept.ts): each worker writes its snapshot there itself, one
 * transaction per snapshot, only what changed; a new worker takes the file over and restores what it holds. Workers
 * of one session overlap: one the host killed (a stop, a late snapshot, a reset) may still be running its write while
 * the next one starts. The server and any worker crash at any step.
 *
 * Bindings are names whose value is the cell that last set it; a cell sets one name to its own number, so a state's
 * version is its highest value. The host acknowledges a cell's snapshot (the cell's answer says it was kept) only
 * from the session's current worker.
 *
 * Guards, each with its must-fail configuration:
 *   - OwnerGuard (KeptBindings.noOwner.cfg): a write commits only while the file names its worker as owner; the next
 *     worker takes it over as it opens it.
 *   - Atomic (KeptBindings.torn.cfg): a snapshot's rows commit in one transaction.
 *
 * @reads mods/kernel/worker/kept.ts
 * @reads mods/kernel/worker/program.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  Names,
  MaxCells,
  MaxWorkers,
  OwnerGuard,
  Atomic

VARIABLES
  file,       \* the committed rows: Names -> cell
  owner,      \* the worker the file names as owner (0: none yet)
  mem,        \* each worker's bindings: Workers -> [Names -> cell]
  alive,      \* the workers whose process runs
  current,    \* the session's worker as the host knows it (0: none)
  writing,    \* per worker, the names of a torn write still to commit (Atomic = FALSE)
  cells,      \* cells run so far
  ended,      \* every state a cell ended with: what a restore may give back
  acked,      \* the newest cell the host told kept
  restored,   \* the states the workers restored, for RestoreNoMix
  started     \* workers started so far

vars == <<file, owner, mem, alive, current, writing, cells, ended, acked, restored, started>>

Workers == 1..MaxWorkers
Cells == 0..MaxCells
State == [Names -> Cells]
Empty == [n \in Names |-> 0]
Version(s) == LET vals == {s[n] : n \in Names} IN CHOOSE v \in vals : \A w \in vals : w <= v

TypeOK ==
  /\ file \in State
  /\ owner \in 0..MaxWorkers
  /\ mem \in [Workers -> State]
  /\ alive \subseteq Workers
  /\ current \in 0..MaxWorkers
  /\ writing \in [Workers -> SUBSET Names]
  /\ cells \in Cells
  /\ acked \in Cells
  /\ started \in 0..MaxWorkers

Init ==
  /\ file = Empty
  /\ owner = 0
  /\ mem = [w \in Workers |-> Empty]
  /\ alive = {}
  /\ current = 0
  /\ writing = [w \in Workers |-> {}]
  /\ cells = 0
  /\ ended = {Empty}
  /\ acked = 0
  /\ restored = {}
  /\ started = 0

(* The host starts the session's next worker: it takes the file over and reads it, in one transaction. *)
Start ==
  /\ current = 0
  /\ started < MaxWorkers
  /\ LET w == started + 1 IN
       /\ started' = w
       /\ alive' = alive \cup {w}
       /\ current' = w
       /\ owner' = w
       /\ mem' = [mem EXCEPT ![w] = file]
       /\ restored' = restored \cup {file}
  /\ UNCHANGED <<file, writing, cells, ended, acked>>

(* The current worker runs a cell, which sets one name. *)
RunCell(n) ==
  /\ current \in alive
  /\ cells < MaxCells
  /\ writing[current] = {}
  /\ cells' = cells + 1
  /\ mem' = [mem EXCEPT ![current][n] = cells + 1]
  /\ ended' = ended \cup {[mem[current] EXCEPT ![n] = cells + 1]}
  /\ UNCHANGED <<file, owner, alive, current, writing, acked, restored, started>>

Owns(w) == ~OwnerGuard \/ owner = w

(* A worker's snapshot, in one transaction: every changed row, or none. Told kept only by the current worker. *)
WriteAll(w) ==
  /\ Atomic
  /\ w \in alive
  /\ Owns(w)
  /\ file' = mem[w]
  /\ acked' = IF w = current THEN Version(mem[w]) ELSE acked
  /\ UNCHANGED <<owner, mem, alive, current, writing, cells, ended, restored, started>>

(* Without the transaction: a snapshot's rows commit one at a time. *)
WriteBegin(w) ==
  /\ ~Atomic
  /\ w \in alive
  /\ writing[w] = {}
  /\ writing' = [writing EXCEPT ![w] = {n \in Names : file[n] # mem[w][n]}]
  /\ writing'[w] # {}
  /\ UNCHANGED <<file, owner, mem, alive, current, cells, ended, acked, restored, started>>

WriteRow(w, n) ==
  /\ w \in alive
  /\ n \in writing[w]
  /\ Owns(w)
  /\ file' = [file EXCEPT ![n] = mem[w][n]]
  /\ writing' = [writing EXCEPT ![w] = @ \ {n}]
  /\ acked' = IF w = current /\ writing'[w] = {} THEN Version(mem[w]) ELSE acked
  /\ UNCHANGED <<owner, mem, alive, current, cells, ended, restored, started>>

(* The host kills its worker (a stop, a late snapshot, a reset): the process may run on a while. *)
Kill ==
  /\ current # 0
  /\ current' = 0
  /\ UNCHANGED <<file, owner, mem, alive, writing, cells, ended, acked, restored, started>>

(* A worker's process ends, mid-write or not: an uncommitted write is gone. *)
Die(w) ==
  /\ w \in alive
  /\ alive' = alive \ {w}
  /\ writing' = [writing EXCEPT ![w] = {}]
  /\ current' = IF current = w THEN 0 ELSE current
  /\ UNCHANGED <<file, owner, mem, cells, ended, acked, restored, started>>

(* The server restarts: every worker ends with it. *)
ServerCrash ==
  /\ alive' = {}
  /\ writing' = [w \in Workers |-> {}]
  /\ current' = 0
  /\ UNCHANGED <<file, owner, mem, cells, ended, acked, restored, started>>

Next ==
  \/ Start
  \/ \E n \in Names : RunCell(n)
  \/ \E w \in Workers : WriteAll(w) \/ WriteBegin(w) \/ Die(w)
  \/ \E w \in Workers, n \in Names : WriteRow(w, n)
  \/ Kill
  \/ ServerCrash

Spec == Init /\ [][Next]_vars

(* "A restart gives back every binding a kept cell made": the file holds the newest kept cell's state, or a later one. *)
NoKeptCellLost == Version(file) >= acked

(* "A restore never mixes two cells' states": what the file holds is what one cell ended with. *)
FileNoMix == file \in ended

(* The same, of what each worker restored. *)
RestoreNoMix == restored \subseteq ended

=============================================================================
