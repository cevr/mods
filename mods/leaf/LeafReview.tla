------------------------------ MODULE LeafReview ------------------------------
(*
 * The Leaf review lifecycle as the runtime has it (mods/leaf/model.ts,
 * review.ts, opencode/courier.ts), each kind of evidence apart: Leaf's result
 * file, the launcher's recorded end, expiry, and the session's own state
 * (live, archived, deleted).
 *
 * A submission records staging before any file and any receipt; once staged, it
 * becomes pending and answers with a receipt. Settling reads evidence in the
 * runtime's order (model.ts observe): a result file decides first (closed,
 * verdict, or invalid -> unavailable); with none, a recorded end means
 * unavailable (never closed); with neither, expiry means expired. Delivery
 * checks the session before inbox admission; an archive between check and admit
 * is the fork's one archive window (windowed).
 *
 * Check: bun scripts/spec.ts mods/leaf/LeafReview.tla
 *
 * @reads mods/leaf/model.ts mods/leaf/review.ts mods/leaf/opencode/courier.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  Ids,
  Results,
  CheckGuards

VARIABLES
  reviews,
  server,
  disk,
  sessions

vars == <<reviews, server, disk, sessions>>

Sessions == {10, 20}
SessionStates == {"live", "archived", "deleted"}
Phases == {"new", "staging", "pending", "refused", "settled", "retired", "delivered"}
Verdicts == {"approve", "approve_with_notes", "request_changes"}
Outcomes == {"none", "closed", "unavailable", "expired"} \cup Verdicts
RetiredStates == {"none", "archived", "deleted"}

Owner(id) == IF id = 3 THEN 20 ELSE 10

Blank == [
  phase |-> "new",
  receipt |-> FALSE,
  staged |-> FALSE,
  result |-> "none",
  ended |-> FALSE,
  expired |-> FALSE,
  outcome |-> "none",
  checked |-> FALSE,
  retired |-> "none",
  delivered |-> 0,
  windowed |-> FALSE
]

ReviewRecords == [
  phase: Phases,
  receipt: BOOLEAN,
  staged: BOOLEAN,
  result: Results \cup {"none"},
  ended: BOOLEAN,
  expired: BOOLEAN,
  outcome: Outcomes,
  checked: BOOLEAN,
  retired: RetiredStates,
  delivered: {0} \cup Sessions,
  windowed: BOOLEAN
]

TypeOK ==
  /\ reviews \in [Ids -> ReviewRecords]
  /\ server \in BOOLEAN
  /\ disk \in BOOLEAN
  /\ sessions \in [Sessions -> SessionStates]

Init ==
  /\ reviews = [id \in Ids |-> Blank]
  /\ server = TRUE
  /\ disk = TRUE
  /\ sessions = [s \in Sessions |-> "live"]

WriteRow(id, val) ==
  /\ reviews' = [reviews EXCEPT ![id] = val]
  /\ UNCHANGED <<server, disk, sessions>>

Record(id) ==
  /\ server
  /\ reviews[id].phase = "new"
  /\ WriteRow(id, [reviews[id] EXCEPT !.phase = "staging"])

Stage(id) ==
  /\ server
  /\ disk
  /\ reviews[id].phase = "staging"
  /\ WriteRow(id, [reviews[id] EXCEPT !.staged = TRUE])

Accept(id) ==
  /\ server
  /\ reviews[id].phase = "staging"
  /\ (CheckGuards => reviews[id].staged)
  /\ WriteRow(id, [reviews[id] EXCEPT !.phase = "pending", !.receipt = TRUE])

Refuse(id) ==
  /\ server
  /\ reviews[id].phase = "staging"
  /\ WriteRow(id, [reviews[id] EXCEPT !.phase = "refused"])

Replay(id) ==
  /\ server
  /\ reviews[id].phase \in {"refused", "pending"}
  /\ WriteRow(id, [reviews[id] EXCEPT !.receipt = (reviews[id].phase = "pending")])

LeafWrites(id, res) ==
  /\ reviews[id].staged
  /\ reviews[id].result = "none"
  /\ WriteRow(id, [reviews[id] EXCEPT !.result = res])

LauncherEnds(id) ==
  /\ reviews[id].staged
  /\ ~reviews[id].ended
  /\ WriteRow(id, [reviews[id] EXCEPT !.ended = TRUE])

Expire(id) ==
  /\ ~reviews[id].expired
  /\ WriteRow(id, [reviews[id] EXCEPT !.expired = TRUE])

Observe(row) ==
  IF row.result = "closed" THEN "closed"
  ELSE IF row.result = "invalid" THEN "unavailable"
  ELSE IF row.result # "none" THEN row.result
  ELSE IF row.ended THEN (IF CheckGuards THEN "unavailable" ELSE "closed")
  ELSE IF row.expired THEN "expired"
  ELSE "none"

Settle(id) ==
  LET row == reviews[id]
      obs == Observe(row)
  IN /\ server
     /\ row.phase = "pending"
     /\ obs # "none"
     /\ WriteRow(id, [row EXCEPT !.phase = "settled", !.outcome = obs])

Check(id) ==
  LET row == reviews[id]
      st == sessions[Owner(id)]
  IN /\ server
     /\ row.phase = "settled"
     /\ ~row.checked
     /\ IF st = "live"
        THEN WriteRow(id, [row EXCEPT !.checked = TRUE])
        ELSE WriteRow(id, [row EXCEPT !.phase = "retired", !.retired = st])

Admit(id) ==
  LET row == reviews[id]
      own == Owner(id)
  IN /\ server
     /\ row.phase = "settled"
     /\ (CheckGuards => row.checked)
     /\ sessions[own] # "deleted"
     /\ WriteRow(id, [row EXCEPT !.phase = "delivered", !.delivered = own, !.windowed = (sessions[own] = "archived")])

Forget(id) ==
  /\ reviews[id].phase = "settled"
  /\ reviews[id].checked
  /\ WriteRow(id, [reviews[id] EXCEPT !.checked = FALSE])

Restart ==
  /\ server' = ~server
  /\ UNCHANGED <<reviews, disk, sessions>>

DiskFlips ==
  /\ disk' = ~disk
  /\ UNCHANGED <<reviews, server, sessions>>

OwnerActs(sess, st) ==
  /\ sessions[sess] = "live"
  /\ sessions' = [sessions EXCEPT ![sess] = st]
  /\ UNCHANGED <<reviews, server, disk>>

Next ==
  \/ \E id \in Ids :
       \/ Record(id)
       \/ Stage(id)
       \/ Accept(id)
       \/ Refuse(id)
       \/ Replay(id)
       \/ \E res \in Results : LeafWrites(id, res)
       \/ LauncherEnds(id)
       \/ Expire(id)
       \/ Settle(id)
       \/ Check(id)
       \/ Admit(id)
       \/ Forget(id)
  \/ Restart
  \/ DiskFlips
  \/ \E sess \in Sessions, st \in {"archived", "deleted"} : OwnerActs(sess, st)

Spec == Init /\ [][Next]_vars

\* No receipt without staged files.
NoReceiptWithoutStage == \A id \in Ids : reviews[id].receipt => reviews[id].staged

\* A refused record never answers with a receipt.
RefusedHasNoReceipt == \A id \in Ids : ~(reviews[id].phase = "refused" /\ reviews[id].receipt)

\* Closed comes only from Leaf's own close, never from launcher termination without a result.
ClosedOnlyFromLeafClose == \A id \in Ids : reviews[id].outcome = "closed" => reviews[id].result = "closed"

\* A verdict outcome matches the result Leaf wrote.
VerdictMatchesResult == \A id \in Ids : reviews[id].outcome \in Verdicts => reviews[id].result = reviews[id].outcome

\* Delivery goes only to the review's owning session.
DeliveredOnlyToOwner == \A id \in Ids : reviews[id].delivered = 0 \/ reviews[id].delivered = Owner(id)

\* Delivery to an archived session occurs only through the post-check window.
WindowedWasCheckedLive == \A id \in Ids : reviews[id].delivered = 0 \/ ~reviews[id].windowed \/ reviews[id].checked

\* Retired names archived or deleted, and a retired review is never delivered.
RetiredNotDelivered == \A id \in Ids :
  reviews[id].retired = "none" \/ (reviews[id].delivered = 0 /\ reviews[id].retired \in {"archived", "deleted"})

Safe ==
  /\ NoReceiptWithoutStage
  /\ RefusedHasNoReceipt
  /\ ClosedOnlyFromLeafClose
  /\ VerdictMatchesResult
  /\ DeliveredOnlyToOwner
  /\ WindowedWasCheckedLive
  /\ RetiredNotDelivered
================================================================================
