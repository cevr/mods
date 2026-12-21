--------------------------- MODULE WaitingLifetime ---------------------------
\* A waiting implementor's cache lifetime: a subagent implementor whose turn ends
\* with background work pending chooses the hour (writtenUntil); a request or ping
\* that uses that cache (Use) extends the hold to its expiry; the hour is cleared
\* only after the cache it was written for has expired. Time advances freely
\* between turns, pending work, requests and pings.
\*
\* A cache is written by a request, never by a turn's end: a turn that starts
\* background work (Start) answers the call in at least one more request (Req)
\* before it ends, and that request's lifetime (life) is what the wait after the
\* turn has to keep (WaitWarm).
EXTENDS Naturals

CONSTANTS Mutant, MaxT, H

\* The five-minute lifetime, as the newest request's life.
F == 1

VARIABLES now, chosen, until, writtenUntil, pending, turn, life, answered
vars == <<now, chosen, until, writtenUntil, pending, turn, life, answered>>

Max(a, b) == IF a > b THEN a ELSE b

Init ==
  /\ now = 0
  /\ chosen = FALSE
  /\ until = 0
  /\ writtenUntil = 0
  /\ pending = FALSE
  /\ turn = "idle"
  /\ life = 0
  /\ answered = TRUE

Tick ==
  /\ now < MaxT
  /\ now' = now + 1
  /\ UNCHANGED <<chosen, until, writtenUntil, pending, turn, life, answered>>

\* A tool call of the running turn starts background work: the call's answer is one more request.
Start ==
  /\ turn = "run"
  /\ pending' = TRUE
  /\ answered' = FALSE
  /\ UNCHANGED <<now, chosen, until, writtenUntil, turn, life>>

\* A request of the running turn writes the cache at the lifetime the session holds.
Req ==
  /\ turn = "run"
  /\ answered' = TRUE
  /\ UNCHANGED <<now, pending, turn>>
  /\ LET grant == pending /\ Mutant \notin {"noPendingGrant", "grantAtEnd"}
          c == chosen \/ grant
     IN /\ chosen' = c
        /\ until' = IF grant \/ (c /\ Mutant # "noExtend") THEN Max(until, now + H) ELSE until
        /\ life' = IF c THEN H ELSE F
        /\ writtenUntil' = IF c THEN Max(writtenUntil, now + H) ELSE writtenUntil

\* A turn ends (its last request answered): work still pending chooses the hour for the requests after it.
End ==
  /\ turn = "run"
  /\ answered
  /\ turn' = "idle"
  /\ UNCHANGED <<now, pending, life, answered, writtenUntil>>
  /\ IF pending
     THEN IF Mutant = "noPendingGrant"
          THEN UNCHANGED <<chosen, until>>
          ELSE /\ chosen' = TRUE
               /\ until' = Max(until, now + H)
     ELSE IF chosen /\ (now >= until \/ Mutant = "earlyClear")
          THEN /\ chosen' = FALSE
               /\ until' = 0
          ELSE UNCHANGED <<chosen, until>>

\* A turn begins (the work's end woke it, or a prompt): a held hour is reconciled with the clock (cleared only after expiry).
Begin ==
  /\ turn = "idle"
  /\ turn' = "run"
  /\ pending' = FALSE
  /\ UNCHANGED <<now, writtenUntil, life, answered>>
  /\ IF chosen /\ (now >= until \/ Mutant = "earlyClear")
     THEN /\ chosen' = FALSE
          /\ until' = 0
     ELSE UNCHANGED <<chosen, until>>

\* A ping used the session's hour cache at now: it runs to now + H.
Use ==
  /\ chosen
  /\ writtenUntil' = Max(writtenUntil, now + H)
  /\ IF Mutant = "noExtend"
     THEN UNCHANGED until
     ELSE until' = Max(until, now + H)
  /\ UNCHANGED <<now, chosen, pending, turn, life, answered>>

Next ==
  \/ Tick
  \/ Start
  \/ Req
  \/ End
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
  /\ life \in {0, F, H}
  /\ answered \in BOOLEAN

\* The lifetime never goes back from the hour to five minutes inside the hour it was written for.
HourHeld == (now < writtenUntil) => chosen

\* A turn ended with work pending has chosen the hour.
PendingChosen == (turn = "idle" /\ pending) => chosen

\* The wait on pending work keeps the cache it needs: the turn's last request wrote it for the hour.
WaitWarm == (turn = "idle" /\ pending) => life = H
=============================================================================
