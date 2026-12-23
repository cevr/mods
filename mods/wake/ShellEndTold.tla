---------------------------- MODULE ShellEndTold ----------------------------
(*
 * Who tells a background shell's end while a cell past its turn waits on it (`h.wait()`) and the plugins reload. The
 * wait takes the end on itself, so the host sends no notice; stopped, it hands the end back and the notice comes. A
 * turn that runs keeps the old plugins until it ends, with the cell's wait in them, while the next instance already
 * tells the cell as lost.
 *
 * Steps:
 *   Reload    the next instance tells the cell lost, and the old one hears it (`lost`, taken as one step: both run in
 *             one process) and stops the wait; with no turn to keep it, the old one closes, which stops the wait too;
 *   TurnEnds  the turn ends, and the old plugins close with it;
 *   ShellEnds the shell ends: its wait answers the cell, or the host's notice tells the session.
 *
 * Mutant: unheard (the old instance is not told, so the lost cell's wait goes on and takes the end).
 *
 * Check: bun scripts/spec.ts mods/wake/ShellEndTold.tla
 *
 * @reads mods/wake/registry.ts mods/kernel/model.ts mods/kernel/worker/workers.ts mods/kernel/waiting.ts
 *)
EXTENDS Integers

CONSTANT Mutant

VARIABLES turn, cell, waits, shell, told

vars == <<turn, cell, waits, shell, told>>

TypeOK ==
  /\ turn \in BOOLEAN /\ waits \in BOOLEAN
  /\ cell \in {"running", "lost"} /\ shell \in {"running", "ended"}
  /\ told \in 0..2

Init == turn \in BOOLEAN /\ cell = "running" /\ waits = TRUE /\ shell = "running" /\ told = 0

Reload ==
  /\ cell = "running" /\ shell = "running"
  /\ cell' = "lost"
  /\ waits' = (turn /\ Mutant = "unheard")
  /\ UNCHANGED <<turn, shell, told>>

TurnEnds ==
  /\ turn /\ turn' = FALSE
  /\ waits' = (waits /\ cell = "running")
  /\ UNCHANGED <<cell, shell, told>>

ShellEnds ==
  /\ shell = "running" /\ shell' = "ended"
  /\ told' = IF waits /\ cell = "lost" THEN told ELSE told + 1
  /\ waits' = FALSE
  /\ UNCHANGED <<turn, cell>>

Next == Reload \/ TurnEnds \/ ShellEnds

Spec == Init /\ [][Next]_vars

\* An ended shell's end was told, once: by the cell that waited on it, or by the host's notice.
EndToldOnce == shell = "ended" => told = 1
=============================================================================
