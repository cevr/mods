-------------------------------- MODULE QuietRest --------------------------------
(*
 * Quiet wakes over the Sabbath's rest and the cache-ttl tick: changes to what a
 * session's staleness check or wake would report arrive before, during and
 * after the rest; the rest ends a minute before the kept wakes fire; the
 * server may stop and start anywhere. Two changes (c1, c2), one owner message,
 * a job that ends (j1), one repeating alarm whose times are 1, 2.
 * An alarm that comes due is a change: the session's go as one wake, placed by
 * its first; a job's end goes as its own letter, among them in due order.
 *
 * Steps, each atomic in the design:
 *   Change        a reported thing changes (a queue item, a commitment standing, a wake due);
 *   OwnerMessage  the owner writes the session: always shown at once, never deferred;
 *   RestStart     the Sabbath's rest begins; no mode-"wake" turn starts in it;
 *   RestEnd       the rest ends; the kept wakes are not due until a minute on;
 *   ReleaseDue    the minute after the rest ends has come;
 *   Release       the kept changes go as one coalesced wake;
 *   Tick          outside the rest (or after ReleaseDue) a pass reports all open changes
 *                 as one wake, and with none open sends nothing;
 *   Hold          a session with no turn running keeps what came in the rest: it stays kept to the release,
 *                 whatever runs later;
 *   SendInTurn    a running turn receives what comes due at once, and only that: what is kept stays kept;
 *   Crash / Start the server stops and starts at any point of the rest, its last minute and after it; what is
 *                 kept survives, and a start keeps what came in the rest while no server ran before it sends anything,
 *                 also where a turn runs by then: only what comes after the start goes to that turn;
 *   EndCame       a job's runner records its exit, whether or not a server runs;
 *   SendEnd       its letter goes: at once outside the rest or while a turn runs, else after ReleaseDue, once
 *                 nothing that came before it in the rest is still open; a kept one never before ReleaseDue.
 *                 A stop before SettleEnd sends it again under the same id, of which the session's inbox keeps one;
 *   TakeEnd       the owner's turn reads a kept end itself (`job wait`): no letter follows;
 *   TurnEnd       the turn the owner's message started ends;
 *   RepeatTick    a time of the repeating alarm comes;
 *   RepeatFire    it fires for every time it missed, and is next due at its next own time.
 *
 * Mutant modes:
 *   "none"         the design this spec asks for
 *   "wakeInRest"   a tick over the rest wakes the session
 *   "dropInRest"   a tick over the rest drops what is open
 *   "perChange"    one message for each open change instead of one coalesced wake
 *   "deferOwner"   the owner's message over the rest waits
 *   "repeatUnchanged" a tick with nothing open sends a wake anyway
 *   "releaseEarly" Release fires at rest end, before the minute is up
 *   "volatile"     a stop drops what was kept over the rest
 *   "osJobInRest"  an alarm's OS job fires it past the hold, which still keeps it (the fault of 2026-12-26)
 *   "endInRest"    a job's end wakes an idle session in the rest (the other fault of that day)
 *   "anyOrder"     the kept wake and the kept ends each go on their own timer
 *   "newId"        an end sent again after a stop goes under a new id
 *   "tellTaken"    an end the owner's turn took goes as a letter too
 *   "holdInTurn"   a running turn's new wake joins the kept one (round 1's fault)
 *   "takeKept"     a running turn's new wake takes the kept one with it
 *   "startSends"   a server that starts in the minute before the release sends the wakes it finds due (round 1's fault)
 *   "startInTurn"  a server that starts while a turn runs keeps the ends it finds but sends the wakes (round 2's fault)
 *   "startHoldsOld" a server that starts in the rest while a turn runs keeps an end from before the rest too (round 3's fault)
 *   "endsFirst"    a server that starts after the release sends the ends it gathered before the wakes it finds due (the same)
 *   "firePerMiss"  the repeating alarm fires once for each time it missed
 *
 * Check: bun scripts/spec.ts mods/wake/QuietRest.tla
 *
 * @reads mods/wake/quiet.ts mods/wake/model.ts mods/wake/memory/quiet.test.ts mods/queue/fresh.ts mods/queue/memory/quiet.test.ts
 *)
EXTENDS Integers, FiniteSets, Sequences

CONSTANT Mutant

\* The repeating alarm shares only the rest and the server with the changes and the job's end: neither reads what the
\* other writes. So each is checked without the other: the alarm where this is TRUE, the rest where it is FALSE.
CONSTANT Repeats

VARIABLES phase, up, changed, open, reported, inbox, ownerMsg, ownerSeen,
          wokeInRest, earlyRelease, wakeCount, batches, emptyWakes,
          turn,      \* a turn of the session runs
          ended,     \* the jobs that ended
          endOpen,   \* ... whose end is not settled yet
          endSent,   \* ... whose letter is in the inbox
          copies,    \* how often each end reached the session, by letter or by the owner's turn
          rested,    \* what came in the rest, in the order it came
          told,      \* what of it was sent after the rest, or though a start had found it, in the order it went (a wake by its first change)
          ticks,     \* the repeating alarm's times that came
          next,      \* the time it is next due
          lastRest,  \* the last of its times before the release
          late,      \* its fires after the rest for a time up to lastRest
          kept,      \* what is kept to the release
          heldInTurn, \* something that came beside a running turn was kept
          found      \* the changes that came in the rest before the server's last start, and were not sent by then

endVars == <<ended, endOpen, endSent, copies>>
orderVars == <<rested, told>>
repeatVars == <<ticks, next, lastRest, late>>
holdVars == <<kept, heldInTurn, found>>
wakeVars == <<phase, up, changed, open, reported, inbox, ownerMsg, ownerSeen,
              earlyRelease, wakeCount, batches, emptyWakes>>
vars == <<wakeVars, wokeInRest, turn, endVars, orderVars, repeatVars, holdVars>>

Changes == {"c1", "c2"}
Owners == {"m1"}
Ends == {"j1"}
Ticks == 2

Range(s) == {s[i] : i \in 1..Len(s)}
\* The place of `x` in what came in the rest; 0 for what did not.
At(x) == IF x \in Range(rested) THEN CHOOSE i \in 1..Len(rested) : rested[i] = x ELSE 0
\* What came in the rest and is still to be sent.
Waiting == {x \in Range(rested) : x \in open \/ (x \in endOpen /\ ~(x \in endSent))}
IsFirst(x) == \A y \in Waiting : At(x) <= At(y)
Came(x) == rested' = IF phase = 1 THEN Append(rested, x) ELSE rested

TypeOK ==
  /\ phase \in 0..3
  /\ up \in BOOLEAN
  /\ changed \subseteq Changes
  /\ open \subseteq Changes
  /\ reported \subseteq Changes
  /\ inbox \subseteq SUBSET Changes
  /\ ownerMsg \subseteq Owners
  /\ ownerSeen \subseteq Owners
  /\ wokeInRest \in BOOLEAN
  /\ earlyRelease \in BOOLEAN
  /\ wakeCount \in 0..4
  /\ batches \in 0..4
  /\ emptyWakes \in 0..2
  /\ turn \in BOOLEAN
  /\ ended \subseteq Ends
  /\ endOpen \subseteq Ends
  /\ endSent \subseteq Ends
  /\ copies \in [Ends -> 0..2]
  /\ Range(rested) \subseteq Changes \cup Ends
  /\ Range(told) \subseteq Range(rested)
  /\ ticks \in 0..Ticks
  /\ next \in 1..(Ticks + 1)
  /\ lastRest \in 0..Ticks
  /\ late \in 0..Ticks
  /\ kept \subseteq Changes \cup Ends
  /\ heldInTurn \in BOOLEAN
  /\ found \subseteq Changes

Init ==
  /\ phase = 0
  /\ up = TRUE
  /\ changed = {}
  /\ open = {}
  /\ reported = {}
  /\ inbox = {}
  /\ ownerMsg = {}
  /\ ownerSeen = {}
  /\ wokeInRest = FALSE
  /\ earlyRelease = FALSE
  /\ wakeCount = 0
  /\ batches = 0
  /\ emptyWakes = 0
  /\ turn = FALSE
  /\ ended = {}
  /\ endOpen = {}
  /\ endSent = {}
  /\ copies = [j \in Ends |-> 0]
  /\ rested = <<>>
  /\ told = <<>>
  /\ ticks = 0
  /\ next = 1
  /\ lastRest = 0
  /\ late = 0
  /\ kept = {}
  /\ heldInTurn = FALSE
  /\ found = {}

Change(c) ==
  /\ c \in Changes
  /\ ~Repeats
  /\ ~(c \in changed)
  /\ c = "c2" => "c1" \in changed \* the two differ only by name: one order stands for both
  /\ changed' = changed \cup {c}
  /\ open' = open \cup {c}
  /\ UNCHANGED <<phase, up, reported, inbox, ownerMsg, ownerSeen, wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>
  /\ Came(c)
  /\ UNCHANGED <<told, turn, endVars, repeatVars>>
  /\ UNCHANGED holdVars

OwnerMessage(m) ==
  /\ m \in Owners
  /\ ~(m \in ownerMsg)
  /\ ownerMsg' = ownerMsg \cup {m}
  /\ ownerSeen' = IF Mutant = "deferOwner" /\ phase \in {1, 2} THEN ownerSeen ELSE ownerSeen \cup {m}
  /\ UNCHANGED <<phase, up, changed, open, reported, inbox, wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>
  /\ turn' = IF Mutant = "deferOwner" /\ phase \in {1, 2} THEN turn ELSE TRUE
  /\ UNCHANGED <<endVars, orderVars, repeatVars>>
  /\ UNCHANGED holdVars

RestStart ==
  /\ phase = 0
  /\ phase' = 1
  /\ UNCHANGED <<up, changed, open, reported, inbox, ownerMsg, ownerSeen, wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>
  /\ UNCHANGED <<turn, endVars, orderVars, repeatVars>>
  /\ UNCHANGED holdVars

RestEnd ==
  /\ phase = 1
  /\ phase' = 2
  /\ UNCHANGED <<up, changed, open, reported, inbox, ownerMsg, ownerSeen, wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>
  /\ UNCHANGED <<turn, endVars, orderVars, repeatVars>>
  /\ UNCHANGED holdVars

ReleaseDue ==
  /\ phase = 2
  /\ phase' = 3
  /\ UNCHANGED <<up, changed, open, reported, inbox, ownerMsg, ownerSeen, wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>
  /\ lastRest' = ticks
  /\ UNCHANGED <<turn, endVars, orderVars, ticks, next, late>>
  /\ UNCHANGED holdVars

\* One wake for every open change: one message naming them all (or, the perChange mutant, one message each).
Send ==
  /\ open # {}
  /\ IF Mutant = "perChange"
     THEN (/\ inbox' = inbox \cup { {c} : c \in open }
           /\ wakeCount' = wakeCount + Cardinality(open))
     ELSE (/\ inbox' = inbox \cup {open}
           /\ wakeCount' = wakeCount + 1)
  /\ batches' = batches + 1
  /\ reported' = reported \cup open
  /\ open' = {}

\* The wake takes its place by the first of its changes that came in the rest: nothing that came before it still waits.
TellWake ==
  LET mine == open \cap Range(rested) IN
  IF mine = {} THEN told' = told
  ELSE \E c \in mine :
         /\ \A d \in mine : At(c) <= At(d)
         /\ IsFirst(c) \/ Mutant = "anyOrder"
         /\ told' = Append(told, c)

Release ==
  /\ up
  /\ phase = 3
  /\ Send
  /\ UNCHANGED <<phase, up, changed, ownerMsg, ownerSeen, wokeInRest, earlyRelease, emptyWakes>>
  /\ TellWake
  /\ UNCHANGED <<rested, turn, endVars, repeatVars>>
  /\ kept' = kept \ open
  /\ UNCHANGED <<heldInTurn, found>>

ReleaseEarly ==
  /\ up
  /\ Mutant = "releaseEarly"
  /\ phase = 2
  /\ Send
  /\ earlyRelease' = TRUE
  /\ UNCHANGED <<phase, up, changed, ownerMsg, ownerSeen, wokeInRest, emptyWakes>>
  /\ UNCHANGED <<orderVars, turn, endVars, repeatVars>>
  /\ kept' = kept \ open
  /\ UNCHANGED <<heldInTurn, found>>

TickNormal ==
  /\ up
  /\ phase \in {0, 3}
  /\ Send
  /\ UNCHANGED <<phase, up, changed, ownerMsg, ownerSeen, wokeInRest, earlyRelease, emptyWakes>>
  /\ IF phase = 3 THEN TellWake ELSE told' = told
  /\ UNCHANGED <<rested, turn, endVars, repeatVars>>
  /\ kept' = kept \ open
  /\ UNCHANGED <<heldInTurn, found>>

\* An end is kept by the same rule as a wake; a turn that runs is where nothing new is kept.
Hold(x) ==
  /\ up
  /\ phase \in {1, 2}
  /\ x \in Waiting \ kept
  /\ ~turn \/ (Mutant = "holdInTurn" /\ x \in open /\ kept # {})
  /\ kept' = kept \cup {x}
  /\ heldInTurn' = (heldInTurn \/ turn)
  /\ UNCHANGED <<found, wakeVars, wokeInRest, turn, endVars, orderVars, repeatVars>>

\* A wake sent before the release is placed too where a start had found what it tells: that was to go in due order.
TellFirst(mine) ==
  IF mine = {} THEN told' = told
  ELSE \E c \in mine :
         /\ \A d \in mine : At(c) <= At(d)
         /\ told' = Append(told, c)

SendInTurn ==
  LET fresh == IF Mutant = "takeKept" THEN open ELSE open \ kept IN
  /\ up
  /\ turn
  /\ phase \in {1, 2}
  /\ open \ kept # {}
  /\ inbox' = inbox \cup {fresh}
  /\ wakeCount' = wakeCount + 1
  /\ batches' = batches + 1
  /\ reported' = reported \cup fresh
  /\ open' = open \ fresh
  /\ kept' = kept \ fresh
  /\ earlyRelease' = (earlyRelease \/ fresh \cap kept # {})
  /\ UNCHANGED <<phase, up, changed, ownerMsg, ownerSeen, emptyWakes, heldInTurn, found, wokeInRest, turn, endVars, rested, repeatVars>>
  /\ TellFirst(fresh \cap found)

\* The mutant's start in the minute before the release: what no batch holds goes now.
StartSends ==
  LET fresh == open \ kept IN
  /\ up
  /\ Mutant = "startSends"
  /\ phase = 2
  /\ \E c \in fresh \cap Range(rested) :
       /\ \A d \in fresh \cap Range(rested) : At(c) <= At(d)
       /\ told' = Append(told, c)
  /\ inbox' = inbox \cup {fresh}
  /\ wakeCount' = wakeCount + 1
  /\ batches' = batches + 1
  /\ reported' = reported \cup fresh
  /\ open' = kept \cap open
  /\ UNCHANGED <<phase, up, changed, ownerMsg, ownerSeen, earlyRelease, emptyWakes, holdVars, wokeInRest, turn, endVars, rested, repeatVars>>

TickQuiet ==
  /\ up
  /\ phase \in {0, 3}
  /\ open = {}
  /\ Mutant # "repeatUnchanged"
  /\ UNCHANGED vars

TickRepeat ==
  /\ up
  /\ Mutant = "repeatUnchanged"
  /\ phase \in {0, 3}
  /\ open = {}
  /\ emptyWakes < 2
  /\ inbox' = inbox \cup {{}}
  /\ wakeCount' = wakeCount + 1
  /\ batches' = batches + 1
  /\ emptyWakes' = emptyWakes + 1
  /\ UNCHANGED <<phase, up, changed, open, reported, ownerMsg, ownerSeen, wokeInRest, earlyRelease>>
  /\ UNCHANGED <<orderVars, turn, endVars, repeatVars>>
  /\ UNCHANGED holdVars

TickWakeInRest ==
  /\ up
  /\ Mutant = "wakeInRest"
  /\ phase = 1
  /\ Send
  /\ wokeInRest' = TRUE
  /\ UNCHANGED <<phase, up, changed, ownerMsg, ownerSeen, earlyRelease, emptyWakes>>
  /\ UNCHANGED <<orderVars, turn, endVars, repeatVars>>
  /\ kept' = kept \ open
  /\ UNCHANGED <<heldInTurn, found>>

TickDropInRest ==
  /\ up
  /\ Mutant = "dropInRest"
  /\ phase = 1
  /\ open # {}
  /\ open' = {}
  /\ UNCHANGED <<phase, up, changed, reported, inbox, ownerMsg, ownerSeen, wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>
  /\ UNCHANGED <<orderVars, turn, endVars, repeatVars>>
  /\ UNCHANGED holdVars

Crash ==
  /\ up
  /\ up' = FALSE
  /\ open' = IF Mutant = "volatile" THEN {} ELSE open
  /\ UNCHANGED <<phase, changed, reported, inbox, ownerMsg, ownerSeen, wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>
  /\ turn' = FALSE
  /\ endOpen' = IF Mutant = "volatile" THEN {} ELSE endOpen
  /\ UNCHANGED <<ended, endSent, copies, orderVars, repeatVars>>
  /\ kept' = IF Mutant = "volatile" THEN {} ELSE kept
  /\ UNCHANGED <<heldInTurn, found>>

\* Ends from before the rest, not sent yet.
OldEnds == {j \in endOpen : ~(j \in endSent) /\ At(j) = 0}

Start ==
  /\ ~up
  /\ up' = TRUE
  /\ UNCHANGED <<phase, changed, open, reported, inbox, ownerMsg, ownerSeen, wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>
  /\ UNCHANGED <<turn, endVars, orderVars, repeatVars>>
  /\ kept' = CASE Mutant \in {"startSends", "endsFirst"} -> kept
               [] Mutant = "startInTurn" /\ turn -> kept \cup (Waiting \cap Ends)
               [] Mutant = "startHoldsOld" /\ turn /\ phase \in {1, 2} -> kept \cup Waiting \cup OldEnds
               [] OTHER -> kept \cup Waiting
  /\ found' = Waiting \cap Changes
  \* What came before the rest is not the rest's: a start keeps none of it from a turn that runs.
  /\ heldInTurn' = (heldInTurn \/ (turn /\ (kept' \ (kept \cup Range(rested))) # {}))

OsJobInRest(c) ==
  /\ up
  /\ Mutant = "osJobInRest"
  /\ phase = 1
  /\ c \in open
  /\ wakeCount < 2
  /\ inbox' = inbox \cup {{c}}
  /\ wakeCount' = wakeCount + 1
  /\ batches' = batches + 1
  /\ wokeInRest' = TRUE
  /\ UNCHANGED <<phase, up, changed, open, reported, ownerMsg, ownerSeen, earlyRelease, emptyWakes, turn, endVars, orderVars, repeatVars>>
  /\ UNCHANGED holdVars

TurnEnd ==
  /\ turn
  /\ turn' = FALSE
  /\ UNCHANGED <<wakeVars, wokeInRest, endVars, orderVars, repeatVars>>
  /\ UNCHANGED holdVars

EndCame(j) ==
  /\ ~Repeats
  /\ ~(j \in ended)
  /\ ended' = ended \cup {j}
  /\ endOpen' = endOpen \cup {j}
  /\ Came(j)
  /\ UNCHANGED <<wakeVars, wokeInRest, turn, endSent, copies, told, repeatVars>>
  /\ UNCHANGED holdVars

\* Whether an end may go now.
MayGo(j) ==
  \/ phase = 0
  \/ phase = 1 /\ ((turn /\ ~(j \in kept)) \/ Mutant = "endInRest")
  \/ phase = 2 /\ ~(j \in kept) /\ (turn \/ ~(j \in Range(rested)))
  \/ phase = 3 /\ \/ ~(j \in Range(rested))
                  \/ j \in endSent
                  \/ IsFirst(j)
                  \/ Mutant = "anyOrder"
                  \/ Mutant = "endsFirst" /\ \A y \in Waiting \cap (kept \cup Ends) : At(j) <= At(y)

SendEnd(j) ==
  /\ up
  /\ j \in endOpen
  /\ MayGo(j)
  /\ copies[j] < 2
  /\ endSent' = endSent \cup {j}
  /\ copies' = [copies EXCEPT ![j] = IF j \in endSent /\ Mutant # "newId" THEN @ ELSE @ + 1]
  /\ told' = IF phase = 3 /\ j \in Range(rested) /\ ~(j \in endSent) THEN Append(told, j) ELSE told
  /\ wokeInRest' = (wokeInRest \/ (phase = 1 /\ ~turn))
  /\ UNCHANGED <<wakeVars, turn, ended, endOpen, rested, repeatVars>>
  /\ kept' = kept \ {j}
  /\ UNCHANGED <<heldInTurn, found>>

SettleEnd(j) ==
  /\ up
  /\ j \in endOpen \cap endSent
  /\ endOpen' = endOpen \ {j}
  /\ UNCHANGED <<wakeVars, wokeInRest, turn, ended, endSent, copies, orderVars, repeatVars>>
  /\ UNCHANGED holdVars

TakeEnd(j) ==
  /\ up
  /\ turn
  /\ j \in endOpen \ endSent
  /\ copies[j] = 0
  /\ copies' = [copies EXCEPT ![j] = 1]
  /\ endOpen' = IF Mutant = "tellTaken" THEN endOpen ELSE endOpen \ {j}
  /\ UNCHANGED <<wakeVars, wokeInRest, turn, ended, endSent, orderVars, repeatVars>>
  /\ kept' = kept \ {j}
  /\ UNCHANGED <<heldInTurn, found>>

RepeatTick ==
  /\ Repeats
  /\ ticks < Ticks
  /\ ticks' = ticks + 1
  /\ UNCHANGED <<wakeVars, wokeInRest, turn, endVars, orderVars, next, lastRest, late>>
  /\ UNCHANGED holdVars

RepeatFire ==
  /\ up
  /\ phase \in {0, 3}
  /\ next <= ticks
  /\ next' = IF Mutant = "firePerMiss" THEN next + 1 ELSE ticks + 1
  /\ late' = IF phase = 3 /\ next <= lastRest THEN late + 1 ELSE late
  /\ UNCHANGED <<wakeVars, wokeInRest, turn, endVars, orderVars, ticks, lastRest>>
  /\ UNCHANGED holdVars

Next ==
  \/ \E c \in Changes : Change(c)
  \/ \E m \in Owners : OwnerMessage(m)
  \/ RestStart
  \/ RestEnd
  \/ ReleaseDue
  \/ Release
  \/ ReleaseEarly
  \/ TickNormal
  \/ \E x \in Changes \cup Ends : Hold(x)
  \/ SendInTurn
  \/ StartSends
  \/ TickQuiet
  \/ TickRepeat
  \/ TickWakeInRest
  \/ TickDropInRest
  \/ Crash
  \/ Start
  \/ \E c \in Changes : OsJobInRest(c)
  \/ TurnEnd
  \/ \E j \in Ends : EndCame(j) \/ SendEnd(j) \/ SettleEnd(j) \/ TakeEnd(j)
  \/ RepeatTick
  \/ RepeatFire

Spec == Init /\ [][Next]_vars

\* No synthetic turn starts in the rest.
NoWakeInRest == ~wokeInRest

\* Kept wakes fire at rest end + a minute, never before.
NotBeforeRelease == ~earlyRelease

\* A running turn receives at once what comes due beside it, whatever is kept.
TurnReceives == ~heldInTurn

\* One wake per send: changes open together arrive in one message.
CoalescedOneWake == wakeCount <= batches

\* Nothing that opened is dropped: it is open or reported.
Kept == changed = reported \cup open

\* A change is reported in at most one message.
ReportedOnce == \A c \in Changes : Cardinality({m \in inbox : c \in m}) <= 1

\* An owner's message is shown at once, never deferred.
OwnerImmediate == ownerMsg = ownerSeen

\* A tick with nothing changed wakes nobody.
UnchangedQuiet == emptyWakes = 0

\* No job's end is lost: it is still owed, or it reached the session.
EndsKept == \A j \in ended : j \in endOpen \/ copies[j] > 0

\* A job's end reaches the session once, across a stop, the rest's edges and the owner's own read of it.
EndsOnce == \A j \in Ends : copies[j] <= 1

\* What the rest kept goes in the order it came due.
DueOrder == \A i, k \in 1..Len(told) : i < k => At(told[i]) < At(told[k])

\* The repeating alarm fires at most once for all the times the rest held.
RepeatOnce == late <= 1

\* After it fired it is due at its own next time.
OwnTimes == next <= ticks + 1
=============================================================================
