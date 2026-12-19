-------------------------------- MODULE QuietRest --------------------------------
(*
 * Quiet wakes over the Sabbath's rest and the cache-ttl tick: changes to what a
 * session's staleness check or wake would report arrive before, during and
 * after the rest; the rest ends a minute before the kept wakes fire; the
 * server may stop and start anywhere. Two changes (c1, c2), one owner message.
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
 *   Crash / Start the server stops and starts; what is kept survives.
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
 *
 * Check: bun scripts/spec.ts mods/wake/QuietRest.tla
 *
 * @reads mods/wake/quiet.ts mods/wake/model.ts mods/queue/fresh.ts mods/queue/memory/quiet.test.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANT Mutant

VARIABLES phase, up, changed, open, reported, inbox, ownerMsg, ownerSeen,
          wokeInRest, earlyRelease, wakeCount, batches, emptyWakes

vars == <<phase, up, changed, open, reported, inbox, ownerMsg, ownerSeen,
          wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>

Changes == {"c1", "c2"}
Owners == {"m1"}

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

Change(c) ==
  /\ c \in Changes
  /\ ~(c \in changed)
  /\ changed' = changed \cup {c}
  /\ open' = open \cup {c}
  /\ UNCHANGED <<phase, up, reported, inbox, ownerMsg, ownerSeen, wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>

OwnerMessage(m) ==
  /\ m \in Owners
  /\ ~(m \in ownerMsg)
  /\ ownerMsg' = ownerMsg \cup {m}
  /\ ownerSeen' = IF Mutant = "deferOwner" /\ phase \in {1, 2} THEN ownerSeen ELSE ownerSeen \cup {m}
  /\ UNCHANGED <<phase, up, changed, open, reported, inbox, wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>

RestStart ==
  /\ phase = 0
  /\ phase' = 1
  /\ UNCHANGED <<up, changed, open, reported, inbox, ownerMsg, ownerSeen, wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>

RestEnd ==
  /\ phase = 1
  /\ phase' = 2
  /\ UNCHANGED <<up, changed, open, reported, inbox, ownerMsg, ownerSeen, wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>

ReleaseDue ==
  /\ phase = 2
  /\ phase' = 3
  /\ UNCHANGED <<up, changed, open, reported, inbox, ownerMsg, ownerSeen, wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>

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

Release ==
  /\ up
  /\ phase = 3
  /\ Send
  /\ UNCHANGED <<phase, up, changed, ownerMsg, ownerSeen, wokeInRest, earlyRelease, emptyWakes>>

ReleaseEarly ==
  /\ up
  /\ Mutant = "releaseEarly"
  /\ phase = 2
  /\ Send
  /\ earlyRelease' = TRUE
  /\ UNCHANGED <<phase, up, changed, ownerMsg, ownerSeen, wokeInRest, emptyWakes>>

TickNormal ==
  /\ up
  /\ phase \in {0, 3}
  /\ Send
  /\ UNCHANGED <<phase, up, changed, ownerMsg, ownerSeen, wokeInRest, earlyRelease, emptyWakes>>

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

TickWakeInRest ==
  /\ up
  /\ Mutant = "wakeInRest"
  /\ phase = 1
  /\ Send
  /\ wokeInRest' = TRUE
  /\ UNCHANGED <<phase, up, changed, ownerMsg, ownerSeen, earlyRelease, emptyWakes>>

TickDropInRest ==
  /\ up
  /\ Mutant = "dropInRest"
  /\ phase = 1
  /\ open # {}
  /\ open' = {}
  /\ UNCHANGED <<phase, up, changed, reported, inbox, ownerMsg, ownerSeen, wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>

Crash ==
  /\ up
  /\ up' = FALSE
  /\ open' = IF Mutant = "volatile" THEN {} ELSE open
  /\ UNCHANGED <<phase, changed, reported, inbox, ownerMsg, ownerSeen, wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>

Start ==
  /\ ~up
  /\ up' = TRUE
  /\ UNCHANGED <<phase, changed, open, reported, inbox, ownerMsg, ownerSeen, wokeInRest, earlyRelease, wakeCount, batches, emptyWakes>>

Next ==
  \/ \E c \in Changes : Change(c)
  \/ \E m \in Owners : OwnerMessage(m)
  \/ RestStart
  \/ RestEnd
  \/ ReleaseDue
  \/ Release
  \/ ReleaseEarly
  \/ TickNormal
  \/ TickQuiet
  \/ TickRepeat
  \/ TickWakeInRest
  \/ TickDropInRest
  \/ Crash
  \/ Start

Spec == Init /\ [][Next]_vars

\* No synthetic turn starts in the rest.
NoWakeInRest == ~wokeInRest

\* Kept wakes fire at rest end + a minute, never before.
NotBeforeRelease == ~earlyRelease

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
=============================================================================
