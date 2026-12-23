------------------------------ MODULE CellRow ------------------------------
(*
 * The row of one running cell in the handle registry (mods/kernel/CELL-OUTLIVES-TURN.md (d), (h)): what is stored,
 * when, and when the row goes. mods/kernel/CellOutlivesTurn.tla takes the letter and the row's removal as one step;
 * here they are apart, with a server that may be killed between any two.
 *
 * Steps:
 *   Write       the row says the next line, stored before that line runs (`line`);
 *   Run         the line starts;
 *   End / Stop  the cell ends and is settled, or it is stopped: no letter, and its row goes;
 *   Kill / Start  the server is killed; the next one settles the open row lost, by the line it holds;
 *   Claim / Send  one letter under one id. The session may refuse it, and the answer that it took it may be lost; the
 *               row goes only on that answer, so a send that stopped short goes again under its id.
 *
 * Mutants: lateLine (a line runs before its row is stored), goesUnsent (the row goes at the send, taken or not),
 * keepRow (the row stays once its letter is known to have arrived).
 *
 * Check: bun scripts/spec.ts mods/wake/CellRow.tla
 *
 * @reads mods/wake/handle.ts mods/wake/registry.ts
 *)
EXTENDS Integers

CONSTANTS Mutant, Lines, MaxKills

VARIABLES up, cell, ran, row, line, inbox, said, kills

vars == <<up, cell, ran, row, line, inbox, said, kills>>

TypeOK ==
  /\ up \in BOOLEAN /\ inbox \in BOOLEAN
  /\ cell \in {"running", "ended", "lost", "stopped"}
  /\ row \in {"open", "settled", "claimed", "delivered", "none"}
  /\ ran \in 1..Lines /\ line \in 1..Lines /\ said \in 0..Lines
  /\ kills \in 0..MaxKills

\* The row is opened at the bound, with the cell in its first line.
Init ==
  /\ up = TRUE /\ cell = "running" /\ ran = 1 /\ row = "open" /\ line = 1
  /\ inbox = FALSE /\ said = 0 /\ kills = 0

Write ==
  /\ up /\ cell = "running" /\ row = "open" /\ line < Lines
  /\ line = ran \/ (Mutant = "lateLine" /\ line < ran)
  /\ line' = line + 1
  /\ UNCHANGED <<up, cell, ran, row, inbox, said, kills>>

Run ==
  /\ up /\ cell = "running" /\ ran < Lines
  /\ line = ran + 1 \/ Mutant = "lateLine"
  /\ ran' = ran + 1
  /\ UNCHANGED <<up, cell, row, line, inbox, said, kills>>

End ==
  /\ up /\ cell = "running" /\ ran = Lines
  /\ cell' = "ended" /\ row' = "settled"
  /\ UNCHANGED <<up, ran, line, inbox, said, kills>>

Stop ==
  /\ up /\ cell = "running"
  /\ cell' = "stopped" /\ row' = "none"
  /\ UNCHANGED <<up, ran, line, inbox, said, kills>>

Kill ==
  /\ up /\ kills < MaxKills
  /\ up' = FALSE /\ kills' = kills + 1
  /\ cell' = IF cell = "running" THEN "lost" ELSE cell
  /\ UNCHANGED <<ran, row, line, inbox, said>>

Start ==
  /\ ~up /\ up' = TRUE
  /\ row' = IF row = "open" THEN "settled" ELSE row
  /\ said' = IF row = "open" THEN line ELSE said
  /\ UNCHANGED <<cell, ran, line, inbox, kills>>

Claim ==
  /\ up /\ row = "settled" /\ row' = "claimed"
  /\ UNCHANGED <<up, cell, ran, line, inbox, said, kills>>

\* takes: the session took the letter; heard: this server learned that it did.
Send(takes, heard) ==
  /\ up /\ row = "claimed" /\ (heard => takes)
  /\ inbox' = (inbox \/ takes)
  /\ row' = IF heard /\ Mutant = "keepRow" THEN "delivered"
            ELSE IF heard \/ Mutant = "goesUnsent" THEN "none" ELSE row
  /\ UNCHANGED <<up, cell, ran, line, said, kills>>

Next == Write \/ Run \/ End \/ Stop \/ Kill \/ Start \/ Claim \/ \E takes, heard \in BOOLEAN : Send(takes, heard)

Spec == Init /\ [][Next]_vars

\* A row goes only once its cell was told, or stopped.
NoneUntold == (row = "none" /\ cell # "stopped") => inbox
\* No line the letter calls unrun ran.
UnrunTrue == said > 0 => ran <= said
\* A told cell leaves no row.
RowGoes == row # "delivered"
\* A stopped cell wakes nobody.
StopQuiet == cell = "stopped" => ~inbox
=============================================================================
