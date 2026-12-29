---------------------------- MODULE ShellEndTold ----------------------------
(*
 * Who tells a background shell's end while a cell past its turn waits on it and the plugins reload, a second shell of
 * the session running beside it. The cell waits by `h.wait()` (`by` = "wait"), which takes the end on itself, so the
 * host sends no notice; stopped, it hands the end back and the notice comes. Or it awaits the shell's own call ("call"):
 * the host sends no notice of that shell at all, and the lost cell's letter tells the end. A turn that runs keeps the
 * old plugins until it ends, with the cell's wait in them, while the next instance already tells the cell as lost.
 * Or the server goes under the cell, and the next one resumes its session (`Restart`), while the command may run on, with
 * no server to tell its end, and the server before may run on too (`old`). Either way the first turn that starts after
 * the loss tells it: told later, it would be a turn more for one cause, or a prompt late.
 *
 * Steps:
 *   CutOff     the plugins reload: the old instance, kept by the turn, reaches no registry, and the next is not up yet;
 *   Reload     the next instance is up and tells the cell lost, and the old one hears it (`lost`) and answers (`left`),
 *              taken as one step: it stops the wait, and an end it kept is told as the cell's; with no turn to keep it,
 *              the old one closes, which stops the wait too;
 *   TurnEnds   the turn ends, and the old plugins close with it, once an end they kept was asked for;
 *   ShellEnds  the awaited shell ends: it answers the running cell; a cell cut off answers too, may run no line on, and
 *              its end, which no registry takes, is kept (`kept`); or the host's notice tells the session, or the lost
 *              cell's letter is owed (a call's);
 *   OtherEnds  the second shell ends: its notice starts a turn, which asks what the owed letter is to say;
 *   Restart    the next server starts and takes the session over, the server before gone or still running;
 *   Starts     a turn of the session starts, the first since the loss (a prompt, a notice, or the turn a restart
 *              resumes): the loss is told in it, and of an awaited shell that still runs, that it does;
 *   LetterGoes the host has had its time (`NOTICE_MS`), or lists its unread notices as a turn starts, with none of the
 *              shell: the letter tells the end the host still knows.
 *
 * Mutants: unheard (the old instance is not told, so the lost cell's wait goes on and takes the end), anyNotice (the
 * turn the second shell's notice starts is taken for one the awaited shell's notice started, and the letter promises it),
 * unkept (an end no registry took is dropped, and the letter says the call's answer is not known), waitsEnd (the letter
 * waits for the end of the awaited shell, whatever turn starts meanwhile), peer (a server that still runs after the next
 * one took its sessions over is taken for a peer, whose cells are not lost).
 *
 * Check: bun scripts/spec.ts mods/wake/ShellEndTold.tla
 *
 * @reads mods/wake/registry.ts mods/wake/service.ts mods/wake/opencode/fate.ts mods/kernel/model.ts mods/kernel/worker/workers.ts mods/kernel/waiting.ts cmd/kernel/call-handles.ts cmd/wake/server.ts
 *)
EXTENDS Integers

CONSTANT Mutant

VARIABLES by, turn, cell, waits, kept, shell, told, letter, other, otherTold, old, first

vars == <<by, turn, cell, waits, kept, shell, told, letter, other, otherTold, old, first>>

TypeOK ==
  /\ by \in {"wait", "call"} /\ turn \in BOOLEAN /\ waits \in BOOLEAN /\ kept \in BOOLEAN
  /\ cell \in {"running", "cut", "lost"} /\ shell \in {"running", "ended"} /\ other \in {"running", "ended"}
  /\ letter \in {"none", "owed", "tells", "promises", "runs"}
  /\ told \in 0..2 /\ otherTold \in 0..2
  /\ old \in BOOLEAN /\ first \in {"none", "with", "without"}

Init ==
  /\ by \in {"wait", "call"} /\ turn \in BOOLEAN
  /\ cell = "running" /\ waits = (by = "wait") /\ kept = FALSE /\ shell = "running" /\ told = 0
  /\ letter = "none" /\ other = "running" /\ otherTold = 0
  /\ old = FALSE /\ first = "none"

CutOff ==
  /\ cell = "running" /\ shell = "running" /\ turn
  /\ cell' = "cut"
  /\ UNCHANGED <<by, turn, waits, kept, shell, told, letter, other, otherTold, old, first>>

Reload ==
  /\ cell = "cut" \/ (cell = "running" /\ shell = "running" /\ ~turn)
  /\ cell' = "lost"
  /\ waits' = (waits /\ turn /\ Mutant = "unheard")
  /\ kept' = FALSE
  /\ told' = IF kept THEN told + 1 ELSE told
  /\ UNCHANGED <<by, turn, shell, letter, other, otherTold, old, first>>

TurnEnds ==
  /\ turn /\ ~kept /\ turn' = FALSE
  /\ waits' = (waits /\ cell = "running")
  /\ UNCHANGED <<by, cell, kept, shell, told, letter, other, otherTold, old, first>>

ShellEnds ==
  /\ shell = "running" /\ shell' = "ended"
  /\ kept' = (cell = "cut" /\ turn /\ Mutant # "unkept")
  /\ letter' = IF by = "call" /\ letter = "none" /\ (cell = "lost" \/ (cell = "cut" /\ ~turn)) THEN "owed" ELSE letter
  /\ told' = IF cell = "running" \/ (by = "wait" /\ ~waits) THEN told + 1 ELSE told
  /\ waits' = FALSE
  /\ UNCHANGED <<by, turn, cell, other, otherTold, old, first>>

OtherEnds ==
  /\ other = "running" /\ other' = "ended"
  /\ otherTold' = otherTold + 1
  /\ letter' = IF letter = "owed" /\ Mutant = "anyNotice" THEN "promises" ELSE letter
  /\ UNCHANGED <<by, turn, cell, waits, kept, shell, told, old, first>>

LetterGoes ==
  /\ letter = "owed" /\ letter' = "tells"
  /\ told' = told + 1
  /\ UNCHANGED <<by, turn, cell, waits, kept, shell, other, otherTold, old, first>>

Restart ==
  /\ cell = "running" /\ shell = "running"
  /\ cell' = "lost" /\ turn' = FALSE /\ waits' = FALSE
  /\ old' \in BOOLEAN
  /\ UNCHANGED <<by, kept, shell, told, letter, other, otherTold, first>>

Starts ==
  /\ cell = "lost" /\ ~turn /\ first = "none" /\ turn' = TRUE
  /\ LET runs == by = "call" /\ shell = "running" /\ letter = "none"
         joins == ~(old /\ Mutant = "peer") /\ ~(runs /\ Mutant = "waitsEnd")
     IN /\ first' = IF joins THEN "with" ELSE "without"
        /\ letter' = IF ~joins THEN letter ELSE IF runs THEN "runs" ELSE IF letter = "owed" THEN "tells" ELSE letter
        /\ told' = IF joins /\ letter = "owed" THEN told + 1 ELSE told
  /\ UNCHANGED <<by, cell, waits, kept, shell, other, otherTold, old>>

Next == CutOff \/ Reload \/ Restart \/ Starts \/ TurnEnds \/ ShellEnds \/ OtherEnds \/ LetterGoes

Spec == Init /\ [][Next]_vars

\* An ended shell's end was told, once: by the cell that waited on it, by the host's notice, by the letter once it went, or once asked for an end kept.
\* A letter that said the shell still runs named how to read its end, and tells no more of it.
EndToldOnce == (shell = "ended" /\ letter # "owed" /\ ~kept) => told = (IF letter = "runs" THEN 0 ELSE 1)
\* The first turn since the loss tells it.
LossToldFirst == first # "without"
OtherToldOnce == other = "ended" => otherTold = 1
\* The letter promises no notice: the host sends none of a shell a call awaited.
LetterTrue == letter # "promises"
=============================================================================
