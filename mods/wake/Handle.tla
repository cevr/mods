-------------------------------- MODULE Handle --------------------------------
(*
 * Wake handle registry and courier interleavings across one session, one cell,
 * two handles (volatile v owned by instance "A", durable d), and two plugin
 * instances ("A", "B") (mods/wake/handle.ts, registry.ts, opencode/courier.ts).
 *
 * Models:
 *   C23: a volatile call exits while its cell is being cut (before its handle
 *        is recorded);
 *   C24: a second plugin instance starts beside the first;
 *   H1-H7, W1: idempotent delivery letters, lost acks, and session deletion.
 *
 * Mutant modes:
 *   "none"          - landed guarded design
 *   "race"          - r1 C23 bug: exit before handle registration is dropped
 *   "globalRestart" - r1 C24 bug: instance B starting marks open volatile handles lost
 *   "late"          - r1 H5 bug: send omits the deleted-session guard
 *
 * Check: bun scripts/spec.ts mods/wake/Handle.tla
 *
 * @reads mods/wake/handle.ts mods/wake/registry.ts mods/wake/opencode/courier.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANT Mutant

VARIABLES
  v,
  d,
  vDone,
  vRead,
  vDropped,
  raced,
  alive,
  inbox,
  names,
  next,
  gone,
  cell,
  late

vars == <<v, d, vDone, vRead, vDropped, raced, alive, inbox, names, next, gone, cell, late>>

Phases == {"none", "open", "settled", "claimed", "delivered", "cancelled"}
Instances == {"A", "B"}
HandleNames == {"v", "d"}
Deliveries == 1..2
Cells == {"idle", "running", "cut"}
HandleRecords == [phase: Phases, delivery: 0..2, starts: 0..1, lost: BOOLEAN]
Fresh == [phase |-> "none", delivery |-> 0, starts |-> 0, lost |-> FALSE]

Settled(h) == IF h.phase = "open" THEN [h EXCEPT !.phase = "settled"] ELSE h
Claimed(h, id) == IF h.phase = "settled" THEN [h EXCEPT !.phase = "claimed", !.delivery = id] ELSE h
Admitted(h, id) == IF h.phase = "claimed" /\ h.delivery = id THEN [h EXCEPT !.phase = "delivered"] ELSE h
Dropped(h) == IF h.phase \in {"open", "settled"} THEN [h EXCEPT !.phase = "cancelled"] ELSE h

TypeOK ==
  /\ v \in HandleRecords
  /\ d \in HandleRecords
  /\ vDone \in BOOLEAN
  /\ vRead \in BOOLEAN
  /\ vDropped \in BOOLEAN
  /\ raced \in BOOLEAN
  /\ alive \subseteq Instances
  /\ inbox \subseteq Deliveries
  /\ names \in [Deliveries -> SUBSET HandleNames]
  /\ next \in 1..3
  /\ gone \in BOOLEAN
  /\ cell \in Cells
  /\ late \in 0..2

Init ==
  /\ v = Fresh
  /\ d = Fresh
  /\ vDone = FALSE
  /\ vRead = FALSE
  /\ vDropped = FALSE
  /\ raced = FALSE
  /\ alive = {"A"}
  /\ inbox = {}
  /\ names = [id \in Deliveries |-> {}]
  /\ next = 1
  /\ gone = FALSE
  /\ cell = "idle"
  /\ late = 0

\* A cell starts a volatile call (no handle yet) and records a durable land (open before work starts).
Begin ==
  /\ ~gone
  /\ cell = "idle"
  /\ v.starts = 0
  /\ "A" \in alive
  /\ cell' = "running"
  /\ v' = [v EXCEPT !.starts = 1]
  /\ d' = [d EXCEPT !.phase = "open", !.starts = d.starts + 1]
  /\ UNCHANGED <<vDone, vRead, vDropped, raced, alive, inbox, names, next, gone, late>>

\* The volatile call's fiber exits while the cell waits, during the cut, or after it.
FinishV ==
  /\ Mutant # "race"
  /\ v.starts = 1
  /\ ~vDone
  /\ "A" \in alive
  /\ v.phase \in {"none", "open"}
  /\ vDone' = TRUE
  /\ UNCHANGED <<v, d, vRead, vDropped, raced, alive, inbox, names, next, gone, cell, late>>

\* r1 C23 mutant: exit signalled before a handle is recorded is dropped.
FinishDrop ==
  /\ Mutant = "race"
  /\ v.starts = 1
  /\ ~vDone
  /\ "A" \in alive
  /\ v.phase = "none"
  /\ vDone' = TRUE
  /\ vDropped' = TRUE
  /\ UNCHANGED <<v, d, vRead, raced, alive, inbox, names, next, gone, cell, late>>

\* The host replies to the waiting cell before any cut is decided.
Reply ==
  /\ cell = "running"
  /\ vDone
  /\ ~vRead
  /\ vRead' = TRUE
  /\ cell' = "idle"
  /\ UNCHANGED <<v, d, vDone, vDropped, raced, alive, inbox, names, next, gone, late>>

\* W1: the cut records an open handle for every unreplied call, whether or not its fiber already exited.
Cut ==
  /\ cell = "running"
  /\ ~vRead
  /\ cell' = "cut"
  /\ v' = [v EXCEPT !.phase = "open"]
  /\ raced' = (raced \/ vDone)
  /\ UNCHANGED <<d, vDone, vRead, vDropped, alive, inbox, names, next, gone, late>>

\* Observer attached after the handle is recorded yields any already-exited fiber's result.
Observe ==
  /\ v.phase = "open"
  /\ vDone
  /\ ~vDropped
  /\ v' = Settled(v)
  /\ UNCHANGED <<d, vDone, vRead, vDropped, raced, alive, inbox, names, next, gone, cell, late>>

SettleD ==
  /\ d.phase = "open"
  /\ d' = Settled(d)
  /\ UNCHANGED <<v, vDone, vRead, vDropped, raced, alive, inbox, names, next, gone, cell, late>>

\* Instance "B" starts beside "A"; in the globalRestart mutant it wrongly marks open volatile handles lost.
StartB ==
  /\ "B" \notin alive
  /\ alive' = alive \cup {"B"}
  /\ v' = IF Mutant = "globalRestart" /\ v.phase = "open"
          THEN [v EXCEPT !.phase = "settled", !.lost = TRUE]
          ELSE v
  /\ UNCHANGED <<d, vDone, vRead, vDropped, raced, inbox, names, next, gone, cell, late>>

\* An instance ends; only "A"'s end loses v if open and unobserved.
Retire(o) ==
  /\ o \in alive
  /\ alive' = alive \ {o}
  /\ cell' = IF o = "A" /\ cell = "running" THEN "idle" ELSE cell
  /\ v' = IF o = "A" /\ v.phase = "open" THEN [v EXCEPT !.phase = "settled", !.lost = TRUE] ELSE v
  /\ UNCHANGED <<d, vDone, vRead, vDropped, raced, inbox, names, next, gone, late>>

\* H6: one letter claimed for every settled handle not yet told.
Claim ==
  /\ ~gone
  /\ (v.phase = "settled" \/ d.phase = "settled")
  /\ next <= 2
  /\ next' = next + 1
  /\ names' = [names EXCEPT ![next] =
       {n \in HandleNames : IF n = "v" THEN v.phase = "settled" ELSE d.phase = "settled"}]
  /\ v' = Claimed(v, next)
  /\ d' = Claimed(d, next)
  /\ UNCHANGED <<vDone, vRead, vDropped, raced, alive, inbox, gone, cell, late>>

\* Send an owed letter; ack = FALSE models a lost reply after the host admitted the id.
Send(id, ack) ==
  /\ id \in ({v.delivery, d.delivery} \ {0})
  /\ (Mutant # "late" => ~gone)
  /\ ((v.phase = "claimed" /\ v.delivery = id) \/ (d.phase = "claimed" /\ d.delivery = id))
  /\ inbox' = IF gone THEN inbox ELSE inbox \cup {id}
  /\ late' = IF gone THEN (IF late < 2 THEN late + 1 ELSE 2) ELSE late
  /\ v' = IF ack THEN Admitted(v, id) ELSE v
  /\ d' = IF ack THEN Admitted(d, id) ELSE d
  /\ UNCHANGED <<vDone, vRead, vDropped, raced, alive, names, next, gone, cell>>

CancelD ==
  /\ d.phase = "open"
  /\ d' = [d EXCEPT !.phase = "cancelled"]
  /\ UNCHANGED <<v, vDone, vRead, vDropped, raced, alive, inbox, names, next, gone, cell, late>>

\* Session deleted: open or untold settled handles cancel; already-claimed letters rely on Send's guard.
Forget ==
  /\ ~gone
  /\ gone' = TRUE
  /\ cell' = "idle"
  /\ v' = Dropped(v)
  /\ d' = Dropped(d)
  /\ UNCHANGED <<vDone, vRead, vDropped, raced, alive, inbox, names, next, late>>

Next ==
  \/ Begin
  \/ FinishV
  \/ FinishDrop
  \/ Reply
  \/ Cut
  \/ Observe
  \/ SettleD
  \/ StartB
  \/ \E o \in Instances : Retire(o)
  \/ Claim
  \/ \E id \in Deliveries, ack \in BOOLEAN : Send(id, ack)
  \/ CancelD
  \/ Forget

Spec == Init /\ [][Next]_vars

Told(name) == Cardinality({id \in inbox : name \in names[id]})

\* H1: a handle is told at most once, and a delivered one exactly once.
Once ==
  /\ Told("v") <= 1
  /\ Told("d") <= 1
  /\ (v.phase = "delivered" => Told("v") = 1)
  /\ (d.phase = "delivered" => Told("d") = 1)

\* H2: no letter names a handle that has not settled.
SettledOnly ==
  /\ (Told("v") = 1 => v.phase \in {"claimed", "delivered"})
  /\ (Told("d") = 1 => d.phase \in {"claimed", "delivered"})

\* H7: nothing is started twice.
StartedOnce == v.starts <= 1 /\ d.starts <= 1

\* H4: only the volatile call is ever lost.
Durable == ~d.lost

\* C24: a call is lost only by its own owner's end.
OwnLoss == v.lost => "A" \notin alive

\* W1: every call a cut cell left in flight has a handle.
CutHasHandle == cell = "cut" => v.phase # "none"

\* C23: a result that exists is never stuck behind an open handle that dropped its exit.
NoLoss == (v.phase = "open" /\ vDone) => ~vDropped

\* H5: nothing is admitted for a deleted session.
Quiet == late = 0

Safe == Once /\ SettledOnly /\ StartedOnce /\ Durable /\ OwnLoss /\ CutHasHandle /\ NoLoss /\ Quiet

\* Witness (expected violated on the safe model): the call ended before its handle was recorded, and still delivered.
RaceNeverSeen == ~(raced /\ v.phase = "delivered" /\ ~v.lost)
================================================================================
