------------------------------------ MODULE Shown ------------------------------------
(*
 * A run of lines a subagent session was already shown is one line in a new answer. A compaction takes the earlier
 * answers out of the session's reach, and it can end while a cell runs and its answer is still to be made: an answer
 * made after it must not point at them.
 *
 * One session, whose calls run one at a time. A cell prints one run; the answer looks the run up, replaces or shows
 * it, and records it, in one step (mods/kernel/model.ts makes it in one synchronous read). A reset is a compaction's
 * end, whose hook the host awaits before the next request, or a revert, a delete or a plugin start, which do the same
 * to the record.
 *
 * ClearsRecord FALSE: a reset leaves the record as it was. LooksAtEnd FALSE: the record is read when the cell starts.
 *
 * @reads mods/kernel/model.ts
 * @reads mods/kernel/shown.ts
 * @reads cmd/kernel/server.ts
 *)
EXTENDS Integers

CONSTANTS Runs, MaxResets, MaxAnswers, ClearsRecord, LooksAtEnd

VARIABLES
  resets,    \* how many resets have happened
  record,    \* the run -> the reset count when it was last shown whole, None when the record does not hold it
  spent,     \* the runs replaced since the last reset the record knows of
  cell,      \* the run the running cell prints, None when none runs
  held,      \* the record as the cell saw it when it started
  answers,   \* how many answers were made
  last,      \* the last answer: its run, whether it was replaced, when the lines it points at were shown, when it was made
  replaced   \* the runs replaced since the last reset, as the reader counts them

vars == <<resets, record, spent, cell, held, answers, last, replaced>>

None == -1
NoAnswer == [run |-> None, pointed |-> FALSE, shownIn |-> None, madeIn |-> None, again |-> FALSE]

TypeOK ==
  /\ resets \in 0..MaxResets
  /\ record \in [Runs -> None..MaxResets]
  /\ held \in [Runs -> None..MaxResets]
  /\ spent \subseteq Runs
  /\ replaced \subseteq Runs
  /\ cell \in Runs \cup {None}
  /\ answers \in 0..MaxAnswers
  /\ last \in [run : Runs \cup {None}, pointed : BOOLEAN, shownIn : None..MaxResets, madeIn : None..MaxResets, again : BOOLEAN]

Init ==
  /\ resets = 0
  /\ record = [r \in Runs |-> None]
  /\ held = [r \in Runs |-> None]
  /\ spent = {}
  /\ replaced = {}
  /\ cell = None
  /\ answers = 0
  /\ last = NoAnswer

CellStarts(r) ==
  /\ cell = None
  /\ answers < MaxAnswers
  /\ cell' = r
  /\ held' = record
  /\ UNCHANGED <<resets, record, spent, answers, last, replaced>>

Seen == IF LooksAtEnd THEN record ELSE held

AnswerMade ==
  /\ cell # None
  /\ LET points == Seen[cell] # None /\ cell \notin spent IN
       /\ last' = [run |-> cell, pointed |-> points, shownIn |-> Seen[cell], madeIn |-> resets, again |-> cell \in replaced]
       /\ IF points
            THEN /\ spent' = spent \cup {cell}
                 /\ replaced' = replaced \cup {cell}
                 /\ UNCHANGED record
            ELSE /\ record' = [record EXCEPT ![cell] = resets]
                 /\ UNCHANGED <<spent, replaced>>
  /\ cell' = None
  /\ held' = [r \in Runs |-> None]
  /\ answers' = answers + 1
  /\ UNCHANGED resets

\* The cell is aborted: no answer is made.
CellAborted ==
  /\ cell # None
  /\ cell' = None
  /\ held' = [r \in Runs |-> None]
  /\ UNCHANGED <<resets, record, spent, answers, last, replaced>>

Reset ==
  /\ resets < MaxResets
  /\ resets' = resets + 1
  /\ replaced' = {}
  /\ IF ClearsRecord
       THEN /\ record' = [r \in Runs |-> None]
            /\ spent' = {}
       ELSE UNCHANGED <<record, spent>>
  /\ UNCHANGED <<cell, held, answers, last>>

Next ==
  \/ \E r \in Runs : CellStarts(r)
  \/ AnswerMade
  \/ CellAborted
  \/ Reset

Spec == Init /\ [][Next]_vars

\* An answer made after a reset replaces no run from before it.
NoLineOutOfReach == last.pointed => last.shownIn = last.madeIn

\* A run printed again after its replacement is shown whole.
PrintedAgainIsWhole == last.again => ~last.pointed
======================================================================================
