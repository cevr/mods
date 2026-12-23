---------------------------- MODULE CellEndSaves ----------------------------
(*
 * What a cell sets after its turn, saved as it ends (mods/kernel/CELL-OUTLIVES-TURN.md, "The save at a cell's end").
 * CellOutlivesTurn.tla has a save as a step that may come at any time; this model has when it is owed, and what is lost
 * when the worker goes. A cell sets one value in its turn (1) and one past its bound (2).
 *
 * Steps, each atomic in the design:
 *   Open, Bound   a call starts a cell, one open at a time; at its bound it is answered, saved, and runs on;
 *   Set           a cell that runs on sets its last value;
 *   End           it ends: a save is owed;
 *   Ask, Land     no call open: the worker's bindings are taken for the ended cell (the debt is paid as they are asked
 *                 for), then stored, then its letter goes. No call starts between;
 *   Told          its end has a save already (another's took it): its letter goes;
 *   Beside        a call is open: its letter goes at once, the save still owed;
 *   Answer        the open call ends in its turn, and its own save pays what is owed;
 *   Pay           no call open: a save still owed (a stopped cell's, one told beside a call) is taken;
 *   Cancel        a running cell is stopped: no letter, a save owed;
 *   Idle          the worker of a session with nothing running and nothing owed stops;
 *   Down          the server or the worker goes, at any step: an end being saved is told as it is, saying that it was not.
 *
 * Mutants, each breaking the invariant its configuration names: noSave (an end owes and takes none), tellFirst (the
 * letter goes as the save is asked for), paidLate (the debt is cleared as the save lands, not as it is asked for),
 * tellTwice (the save under way tells an end the server's stop told), runsOn (a stopped cell sets its value).
 *
 * Check: bun scripts/spec.ts mods/kernel/CellEndSaves.tla
 *
 * @reads mods/kernel/model.ts mods/kernel/worker/workers.ts
 *)
EXTENDS Integers

CONSTANTS Mutant, Cells

VARIABLES up, st, mem, disk, owed, job, shot, told, said, beside, idleLost, downLost, moved

vars == <<up, st, mem, disk, owed, job, shot, told, said, beside, idleLost, downLost, moved>>

Nothing == [c \in Cells |-> 0]
NoOpen == \A c \in Cells : st[c] # "open"
Twice(n) == IF n < 2 THEN n + 1 ELSE 2

TypeOK ==
  /\ up \in BOOLEAN /\ owed \in BOOLEAN /\ moved \in BOOLEAN
  /\ st \in [Cells -> {"none", "open", "live", "ended", "over", "stopped", "lost"}]
  /\ mem \in [Cells -> 0..2] /\ disk \in [Cells -> 0..2] /\ shot \in [Cells -> 0..2]
  /\ job \in Cells \cup {0}
  /\ told \in [Cells -> 0..2]
  /\ said \subseteq Cells /\ beside \subseteq Cells /\ idleLost \subseteq Cells /\ downLost \subseteq Cells

Init ==
  /\ up = TRUE /\ owed = FALSE /\ job = 0
  /\ st = [c \in Cells |-> "none"]
  /\ mem = Nothing /\ disk = Nothing /\ shot = Nothing /\ told = Nothing
  /\ said = {} /\ beside = {} /\ idleLost = {} /\ downLost = {} /\ moved = FALSE

Open(c) ==
  /\ up /\ NoOpen /\ job = 0 /\ st[c] = "none"
  /\ st' = [st EXCEPT ![c] = "open"] /\ mem' = [mem EXCEPT ![c] = 1]
  /\ UNCHANGED <<up, disk, owed, job, shot, told, said, beside, idleLost, downLost, moved>>

\* The answer, at the bound or at the cell's own end in its turn: either way the call saves.
Answered(c, to) ==
  /\ up /\ st[c] = "open"
  /\ st' = [st EXCEPT ![c] = to] /\ disk' = mem /\ owed' = FALSE
  /\ UNCHANGED <<up, mem, job, shot, told, said, beside, idleLost, downLost, moved>>
Bound(c) == Answered(c, "live")
Answer(c) == Answered(c, "over")

Set(c) ==
  /\ up /\ mem[c] = 1 /\ (st[c] = "live" \/ (Mutant = "runsOn" /\ st[c] = "stopped"))
  /\ mem' = [mem EXCEPT ![c] = 2] /\ moved' = (moved \/ st[c] = "stopped")
  /\ UNCHANGED <<up, st, disk, owed, job, shot, told, said, beside, idleLost, downLost>>

End(c) ==
  /\ up /\ st[c] = "live" /\ mem[c] = 2
  /\ st' = [st EXCEPT ![c] = "ended"] /\ owed' = (Mutant # "noSave")
  /\ UNCHANGED <<up, mem, disk, job, shot, told, said, beside, idleLost, downLost, moved>>

Ask(c) ==
  /\ up /\ NoOpen /\ job = 0 /\ st[c] = "ended" /\ owed
  /\ job' = c /\ shot' = mem /\ owed' = (Mutant = "paidLate")
  /\ IF Mutant = "tellFirst"
     THEN st' = [st EXCEPT ![c] = "over"] /\ told' = [told EXCEPT ![c] = Twice(told[c])]
     ELSE UNCHANGED <<st, told>>
  /\ UNCHANGED <<up, mem, disk, said, beside, idleLost, downLost, moved>>

Land ==
  /\ job # 0 /\ (up \/ Mutant = "tellTwice")
  /\ disk' = IF up THEN shot ELSE disk
  /\ job' = 0 /\ owed' = (IF Mutant = "paidLate" THEN FALSE ELSE owed)
  /\ IF Mutant = "tellFirst" THEN UNCHANGED <<st, told>>
     ELSE st' = [st EXCEPT ![job] = "over"] /\ told' = [told EXCEPT ![job] = Twice(told[job])]
  /\ UNCHANGED <<up, mem, shot, said, beside, idleLost, downLost, moved>>

Told(c) ==
  /\ up /\ NoOpen /\ job = 0 /\ st[c] = "ended" /\ ~owed
  /\ st' = [st EXCEPT ![c] = "over"] /\ told' = [told EXCEPT ![c] = Twice(told[c])]
  /\ UNCHANGED <<up, mem, disk, owed, job, shot, said, beside, idleLost, downLost, moved>>

Beside(c) ==
  /\ up /\ ~NoOpen /\ st[c] = "ended"
  /\ st' = [st EXCEPT ![c] = "over"] /\ told' = [told EXCEPT ![c] = Twice(told[c])] /\ beside' = beside \cup {c}
  /\ UNCHANGED <<up, mem, disk, owed, job, shot, said, idleLost, downLost, moved>>

Pay ==
  /\ up /\ NoOpen /\ job = 0 /\ owed
  /\ disk' = mem /\ owed' = FALSE
  /\ UNCHANGED <<up, st, mem, job, shot, told, said, beside, idleLost, downLost, moved>>

Cancel(c) ==
  /\ up /\ st[c] = "live"
  /\ st' = [st EXCEPT ![c] = "stopped"] /\ owed' = (Mutant # "noSave")
  /\ UNCHANGED <<up, mem, disk, job, shot, told, said, beside, idleLost, downLost, moved>>

Idle ==
  /\ up /\ job = 0 /\ ~owed /\ \A c \in Cells : st[c] \notin {"open", "live", "ended"}
  /\ up' = FALSE /\ idleLost' = {c \in Cells : disk[c] # mem[c]}
  /\ UNCHANGED <<st, mem, disk, owed, job, shot, told, said, beside, downLost, moved>>

\* Each cell still running, or open, is told lost; one that ended is told as it ended, and that it was not saved.
Down ==
  /\ up /\ up' = FALSE
  /\ LET ends == {c \in Cells : st[c] = "ended"} IN
     /\ st' = [c \in Cells |-> IF c \in ends THEN "over" ELSE IF st[c] \in {"open", "live"} THEN "lost" ELSE st[c]]
     /\ told' = [c \in Cells |-> IF c \in ends \/ st[c] = "live" THEN Twice(told[c]) ELSE told[c]]
     /\ said' = said \cup ends
  /\ downLost' = {c \in Cells : disk[c] # mem[c]}
  /\ job' = IF Mutant = "tellTwice" THEN job ELSE 0
  /\ UNCHANGED <<mem, disk, owed, shot, beside, idleLost, moved>>

Next ==
  \/ Land \/ Pay \/ Idle \/ Down
  \/ \E c \in Cells : Open(c) \/ Bound(c) \/ Answer(c) \/ Set(c) \/ End(c) \/ Ask(c) \/ Told(c) \/ Beside(c) \/ Cancel(c)

Spec == Init /\ [][Next]_vars

\* The idle stop, which is planned, loses nothing any cell set.
IdleKeeps == idleLost = {}
\* A cell told of its end lost nothing when its kernel went, unless its letter says so or it was told beside an open call,
\* whose own answer says that what came since the last save is gone.
NothingUnsaid == \A c \in downLost : (st[c] = "over" /\ told[c] > 0) => c \in said \cup beside
WakesOnce == \A c \in Cells : told[c] <= 1
\* A stopped cell sets nothing more, and is told to nobody.
StoppedStays == ~moved /\ \A c \in Cells : st[c] = "stopped" => told[c] = 0
=============================================================================
