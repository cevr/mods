---------------------------- MODULE CellEndSaves ----------------------------
(*
 * What a cell sets after its turn, saved as it ends (mods/kernel/CELL-OUTLIVES-TURN.md, "The save at a cell's end").
 * CellOutlivesTurn.tla has a save as a step that may come at any time; this model has when it is owed, and what is lost
 * when the worker goes. A cell sets one value in its turn (1) and one past its bound (2).
 *
 * Steps, each atomic in the design:
 *   Open, Bound   a call starts a cell, one open at a time; at its bound it is answered, saved, and runs on;
 *   Say           the row of a cell that runs on names what its next line sets, before the line runs;
 *   Set           it sets its last value;
 *   End           it ends: a save is owed;
 *   Ask, Land     no call open: the worker's bindings are taken for the ended cell (the debt is paid as they are asked
 *                 for), then stored, then its letter goes. No call starts between;
 *   Told          its end has a save already (another's took it): its letter goes;
 *   Beside        a call is open: its letter goes at once, the save still owed;
 *   Answer        the open call ends in its turn, and its own save pays what is owed;
 *   Pay           no call open: a save still owed (a stopped cell's, one told beside a call) is taken;
 *   Cancel        a running cell is stopped: no letter, a save owed;
 *   Idle          the worker of a session with nothing running and nothing owed stops;
 *   Stop          the server stops with a moment to spare, no call open and no save under way: the cells run no further, the
 *                 worker's bindings are stored, then each cell still running is told lost;
 *   Down          the server or the worker goes, at any step: an end being saved is told as it is, saying that it was not, and
 *                 a cell still running is told lost with the names its row has.
 *
 * A save takes a name off a row when it has the value the line set, and at no other time.
 *
 * Mutants, each breaking the invariant its configuration names: noSave (an end owes and takes none), tellFirst (the
 * letter goes as the save is asked for), paidLate (the debt is cleared as the save lands, not as it is asked for),
 * tellTwice (the save under way tells an end the server's stop told), runsOn (a stopped cell sets its value), saysLate (a
 * line's names go to the row after it ran), landClears (a save that lands clears each row's names, those set since it was
 * taken too), stopTakesNone (a stop with a moment to spare takes no save).
 *
 * Check: bun scripts/spec.ts mods/kernel/CellEndSaves.tla
 *
 * @reads mods/kernel/model.ts mods/kernel/worker/workers.ts
 *)
EXTENDS Integers

CONSTANTS Mutant, Cells

VARIABLES up, st, mem, disk, owed, job, shot, told, said, beside, idleLost, downLost, moved, named, stopLost

vars == <<up, st, mem, disk, owed, job, shot, told, said, beside, idleLost, downLost, moved, named, stopLost>>

Nothing == [c \in Cells |-> 0]
NoOpen == \A c \in Cells : st[c] # "open"
Twice(n) == IF n < 2 THEN n + 1 ELSE 2
\* The names left on the rows once `has` is stored.
Left(has) == {c \in named : has[c] # 2}

TypeOK ==
  /\ up \in BOOLEAN /\ owed \in BOOLEAN /\ moved \in BOOLEAN
  /\ st \in [Cells -> {"none", "open", "live", "ended", "over", "stopped", "lost"}]
  /\ mem \in [Cells -> 0..2] /\ disk \in [Cells -> 0..2] /\ shot \in [Cells -> 0..2]
  /\ job \in Cells \cup {0}
  /\ told \in [Cells -> 0..2]
  /\ said \subseteq Cells /\ beside \subseteq Cells /\ idleLost \subseteq Cells /\ downLost \subseteq Cells
  /\ named \subseteq Cells /\ stopLost \subseteq Cells

Init ==
  /\ up = TRUE /\ owed = FALSE /\ job = 0
  /\ st = [c \in Cells |-> "none"]
  /\ mem = Nothing /\ disk = Nothing /\ shot = Nothing /\ told = Nothing
  /\ said = {} /\ beside = {} /\ idleLost = {} /\ downLost = {} /\ moved = FALSE
  /\ named = {} /\ stopLost = {}

Open(c) ==
  /\ up /\ NoOpen /\ job = 0 /\ st[c] = "none"
  /\ st' = [st EXCEPT ![c] = "open"] /\ mem' = [mem EXCEPT ![c] = 1]
  /\ UNCHANGED <<up, disk, owed, job, shot, told, said, beside, idleLost, downLost, moved, named, stopLost>>

\* The answer, at the bound or at the cell's own end in its turn: either way the call saves.
Answered(c, to) ==
  /\ up /\ st[c] = "open"
  /\ st' = [st EXCEPT ![c] = to] /\ disk' = mem /\ owed' = FALSE /\ named' = Left(mem)
  /\ UNCHANGED <<up, mem, job, shot, told, said, beside, idleLost, downLost, moved, stopLost>>
Bound(c) == Answered(c, "live")
Answer(c) == Answered(c, "over")

Say(c) ==
  /\ up /\ st[c] = "live" /\ c \notin named /\ mem[c] = (IF Mutant = "saysLate" THEN 2 ELSE 1)
  /\ named' = named \cup {c}
  /\ UNCHANGED <<up, st, mem, disk, owed, job, shot, told, said, beside, idleLost, downLost, moved, stopLost>>

Set(c) ==
  /\ up /\ mem[c] = 1 /\ (c \in named \/ Mutant = "saysLate" \/ st[c] = "stopped")
  /\ (st[c] = "live" \/ (Mutant = "runsOn" /\ st[c] = "stopped"))
  /\ mem' = [mem EXCEPT ![c] = 2] /\ moved' = (moved \/ st[c] = "stopped")
  /\ UNCHANGED <<up, st, disk, owed, job, shot, told, said, beside, idleLost, downLost, named, stopLost>>

End(c) ==
  /\ up /\ st[c] = "live" /\ mem[c] = 2
  /\ st' = [st EXCEPT ![c] = "ended"] /\ owed' = (Mutant # "noSave")
  /\ UNCHANGED <<up, mem, disk, job, shot, told, said, beside, idleLost, downLost, moved, named, stopLost>>

Ask(c) ==
  /\ up /\ NoOpen /\ job = 0 /\ st[c] = "ended" /\ owed
  /\ job' = c /\ shot' = mem /\ owed' = (Mutant = "paidLate")
  /\ IF Mutant = "tellFirst"
     THEN st' = [st EXCEPT ![c] = "over"] /\ told' = [told EXCEPT ![c] = Twice(told[c])]
     ELSE UNCHANGED <<st, told>>
  /\ UNCHANGED <<up, mem, disk, said, beside, idleLost, downLost, moved, named, stopLost>>

Land ==
  /\ job # 0 /\ (up \/ Mutant = "tellTwice")
  /\ disk' = IF up THEN shot ELSE disk
  /\ job' = 0 /\ owed' = (IF Mutant = "paidLate" THEN FALSE ELSE owed)
  /\ named' = (IF Mutant = "landClears" THEN {} ELSE IF up THEN Left(shot) ELSE named)
  /\ IF Mutant = "tellFirst" THEN UNCHANGED <<st, told>>
     ELSE st' = [st EXCEPT ![job] = "over"] /\ told' = [told EXCEPT ![job] = Twice(told[job])]
  /\ UNCHANGED <<up, mem, shot, said, beside, idleLost, downLost, moved, stopLost>>

Told(c) ==
  /\ up /\ NoOpen /\ job = 0 /\ st[c] = "ended" /\ ~owed
  /\ st' = [st EXCEPT ![c] = "over"] /\ told' = [told EXCEPT ![c] = Twice(told[c])]
  /\ UNCHANGED <<up, mem, disk, owed, job, shot, said, beside, idleLost, downLost, moved, named, stopLost>>

Beside(c) ==
  /\ up /\ ~NoOpen /\ st[c] = "ended"
  /\ st' = [st EXCEPT ![c] = "over"] /\ told' = [told EXCEPT ![c] = Twice(told[c])] /\ beside' = beside \cup {c}
  /\ UNCHANGED <<up, mem, disk, owed, job, shot, said, idleLost, downLost, moved, named, stopLost>>

Pay ==
  /\ up /\ NoOpen /\ job = 0 /\ owed
  /\ disk' = mem /\ owed' = FALSE /\ named' = Left(mem)
  /\ UNCHANGED <<up, st, mem, job, shot, told, said, beside, idleLost, downLost, moved, stopLost>>

Cancel(c) ==
  /\ up /\ st[c] = "live"
  /\ st' = [st EXCEPT ![c] = "stopped"] /\ owed' = (Mutant # "noSave")
  /\ UNCHANGED <<up, mem, disk, job, shot, told, said, beside, idleLost, downLost, moved, named, stopLost>>

Idle ==
  /\ up /\ job = 0 /\ ~owed /\ \A c \in Cells : st[c] \notin {"open", "live", "ended"}
  /\ up' = FALSE /\ idleLost' = {c \in Cells : disk[c] # mem[c]}
  /\ UNCHANGED <<st, mem, disk, owed, job, shot, told, said, beside, downLost, moved, named, stopLost>>

\* What each cell set is stored before any is told of its end.
Stop ==
  /\ up /\ NoOpen /\ job = 0 /\ up' = FALSE /\ owed' = FALSE
  /\ disk' = (IF Mutant = "stopTakesNone" THEN disk ELSE mem) /\ named' = Left(disk')
  /\ st' = [c \in Cells |-> CASE st[c] = "ended" -> "over" [] st[c] = "live" -> "lost" [] OTHER -> st[c]]
  /\ told' = [c \in Cells |-> IF st[c] \in {"ended", "live"} THEN Twice(told[c]) ELSE told[c]]
  /\ said' = said \cup {c \in Cells : st[c] = "ended"}
  /\ stopLost' = {c \in Cells : disk'[c] # mem[c]}
  /\ UNCHANGED <<mem, job, shot, beside, idleLost, downLost, moved>>

\* Each cell still running, or open, is told lost; one that ended is told as it ended, and that it was not saved.
Down ==
  /\ up /\ up' = FALSE
  /\ LET ends == {c \in Cells : st[c] = "ended"} IN
     /\ st' = [c \in Cells |-> IF c \in ends THEN "over" ELSE IF st[c] \in {"open", "live"} THEN "lost" ELSE st[c]]
     /\ told' = [c \in Cells |-> IF c \in ends \/ st[c] = "live" THEN Twice(told[c]) ELSE told[c]]
     /\ said' = said \cup ends
  /\ downLost' = {c \in Cells : disk[c] # mem[c]}
  /\ job' = IF Mutant = "tellTwice" THEN job ELSE 0
  /\ UNCHANGED <<mem, disk, owed, shot, beside, idleLost, moved, named, stopLost>>

Next ==
  \/ Land \/ Pay \/ Idle \/ Stop \/ Down
  \/ \E c \in Cells : Open(c) \/ Bound(c) \/ Answer(c) \/ Say(c) \/ Set(c) \/ End(c) \/ Ask(c) \/ Told(c) \/ Beside(c) \/ Cancel(c)

Spec == Init /\ [][Next]_vars

\* The idle stop, which is planned, loses nothing any cell set.
IdleKeeps == idleLost = {}
\* A cell told of its end lost nothing when its kernel went, unless its letter says so or it was told beside an open call,
\* whose own answer says that what came since the last save is gone.
NothingUnsaid == \A c \in downLost : (st[c] = "over" /\ told[c] > 0) => c \in said \cup beside
\* A running cell told that it is lost lost nothing its letter does not name. An open one has the lost answer to say it.
LostNamed == \A c \in downLost : (st[c] = "lost" /\ told[c] > 0) => c \in named
\* A stop with a moment to spare loses nothing any cell set.
StopKeeps == stopLost = {}
WakesOnce == \A c \in Cells : told[c] <= 1
\* A stopped cell sets nothing more, and is told to nobody.
StoppedStays == ~moved /\ \A c \in Cells : st[c] = "stopped" => told[c] = 0
=============================================================================
