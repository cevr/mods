--------------------------- MODULE WaitingLifetime ---------------------------
\* A waiting implementor's cache lifetime: a subagent implementor whose turn ends
\* with background work pending chooses the hour (writtenUntil); a request or ping
\* that uses that cache (Use) extends the hold to its expiry; the hour is cleared
\* only after the cache it was written for has expired. Time advances freely
\* between turns, pending work, requests and pings.
EXTENDS Naturals

CONSTANTS Mutant, MaxT, H

VARIABLES now, chosen, until, writtenUntil, pending, turn
vars == <<now, chosen, until, writtenUntil, pending, turn>>

Max(a, b) == IF a > b THEN a ELSE b

Init ==
  /\ now = 0
  /\ chosen = FALSE
  /\ until = 0
  /\ writtenUntil = 0
  /\ pending = FALSE
  /\ turn = "idle"

Tick ==
  /\ now < MaxT
  /\ now' = now + 1
  /\ UNCHANGED <<chosen, until, writtenUntil, pending, turn>>

\* A turn ends: p says whether it left background work pending.
End(p) ==
  /\ turn = "run"
  /\ turn' = "idle"
  /\ pending' = p
  /\ UNCHANGED now
  /\ IF p
     THEN IF Mutant = "noPendingGrant"
          THEN UNCHANGED <<chosen, until, writtenUntil>>
          ELSE /\ chosen' = TRUE
               /\ until' = now + H
               /\ writtenUntil' = Max(writtenUntil, now + H)
     ELSE IF chosen /\ (now >= until \/ Mutant = "earlyClear")
          THEN /\ chosen' = FALSE
               /\ until' = 0
               /\ UNCHANGED writtenUntil
          ELSE UNCHANGED <<chosen, until, writtenUntil>>

\* A turn begins: a held hour is reconciled with the clock (cleared only after expiry).
Begin ==
  /\ turn = "idle"
  /\ turn' = "run"
  /\ pending' = FALSE
  /\ UNCHANGED now
  /\ IF chosen /\ (now >= until \/ Mutant = "earlyClear")
     THEN /\ chosen' = FALSE
          /\ until' = 0
          /\ UNCHANGED writtenUntil
     ELSE UNCHANGED <<chosen, until, writtenUntil>>

\* A request or ping used the session's hour cache at now: it runs to now + H.
Use ==
  /\ chosen
  /\ writtenUntil' = Max(writtenUntil, now + H)
  /\ IF Mutant = "noExtend"
     THEN UNCHANGED until
     ELSE until' = Max(until, now + H)
  /\ UNCHANGED <<now, chosen, pending, turn>>

Next ==
  \/ Tick
  \/ \E p \in BOOLEAN : End(p)
  \/ Begin
  \/ Use

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ now \in 0..MaxT
  /\ chosen \in BOOLEAN
  /\ until \in 0..MaxT + H
  /\ writtenUntil \in 0..MaxT + H
  /\ pending \in BOOLEAN
  /\ turn \in {"idle", "run"}

\* The lifetime never goes back from the hour to five minutes inside the hour it was written for.
HourHeld == (now < writtenUntil) => chosen

\* A turn ending with work pending has chosen the hour.
PendingChosen == pending => chosen
=============================================================================