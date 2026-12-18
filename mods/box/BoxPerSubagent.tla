------------------------------ MODULE BoxPerSubagent ------------------------------
(*
 * One home server with a cap of N boxes, M subagents that each ask for a box,
 * and the server restarting between any two steps.
 *
 * A subagent is first held by the pool (life "pool": no box yet), then admitted
 * (ticket, life "queued") and asks for a box. A box is named from its session
 * and its durable record is written BEFORE create (record set in BeginCreate);
 * a restart forgets everything but that record, so the record is what lets the
 * reaper find the box again by its session-derived name. The box lives on
 * across a restart: absent -> creating -> ready -> inuse, paused (auto-pause
 * while the subagent waits on a child or the owner, or between tool calls),
 * removing -> removed. Create may fail (creating -> absent), the ssh
 * certificate may expire, and a failed removal stays "removing" and visible
 * until retried.
 *
 * When the subagent stops being live (hand-back, cancel, session deleted) its
 * ready box enters "removing" at once; only there are the pushed branch and
 * the request file pushed and checked, and only after the check is the box
 * removed (RemovedMeansRemoved). Tool calls run only in the subagent's own box
 * (NoBoxlessRun): while it is not ready, or the certificate expired, a call
 * waits or fails with a named reason, never on the home host.
 *
 * Mutant = "none" is the design. Each other value takes one guard away:
 * - "recordAfterCreate": the record is written from the create's answer, so a
 *   restart between create and record loses the box (NoOrphanBox).
 * - "noReaper": a finished subagent's box is not moved to removing (NoOrphanBox).
 * - "localFallback": a tool call with no ready box runs on the home host (NoBoxlessRun).
 * - "noCap": create ignores the cap (CapHolds).
 * - "jumpQueue": a later ticket creates before an earlier ticket's create has succeeded (CapHolds).
 * - "heldBox": a subagent still held by the pool creates a box (HeldStartsHoldNoBox).
 * - "reuseBox": a new subagent shares a finished subagent's box (OneBoxOneSubagent).
 * - "removeUnchecked": the box is removed before the branch/request check (RemovedMeansRemoved).
 * - "staleReap": the lost-box reaper trusts a supervisor's memory instead of the durable record, so a second
 *   supervisor over the same record (another location's plugin in the same process) removes a live child's box
 *   (LiveBoxNeverReaped). Found by the real run: create, rm 4 s later, create again, for one child.
 *
 * Check: bun scripts/spec.ts mods/box/BoxPerSubagent.tla
 *
 * @reads mods/box/README.md
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  M,           \* subagents, indexed 1..M
  N,           \* cap on boxes existing or being created
  MaxRestarts, \* server restarts the run may take
  Mutant

Subs == 1..M
Existing == {"creating", "ready", "inuse", "paused", "removing"}
GoneStates == {"absent", "removed"}
Terminal == {"handback", "cancelled", "deleted"}
Reasons == {"none", "box-creating", "box-paused", "box-not-ready", "cert-expired"}

Fresh == [life |-> "pool", box |-> "absent", record |-> FALSE, cert |-> "valid", users |-> {},
          ticket |-> 0, work |-> FALSE, pushed |-> FALSE, checked |-> FALSE, failed |-> FALSE,
          ran |-> "none", reason |-> "none", lost |-> FALSE]

VARIABLES sub, epoch

vars == <<sub, epoch>>

Exists(b) == b \in Existing
Live(s) == sub[s].life \in {"pool", "queued", "running", "waiting"}
Waiting(s) == sub[s].life = "queued" /\ sub[s].box = "absent"
InUseCount == Cardinality({s \in Subs : Exists(sub[s].box)})
\* A start with an earlier CURRENT ticket is waiting at the cap (its box is absent). Creates run concurrently up to
\* N; a later ticket waits while this holds. A failed create moves the start to the back with a new ticket
\* (CreateFail), so its old position cannot block a later ticket.
EarlierWaiting(s) == \E r \in Subs : sub[r].ticket > 0 /\ sub[r].ticket < sub[s].ticket /\ Waiting(r)
\* The number of starts holding a current ticket (ranks 1..TicketCount, unique).
TicketCount == Cardinality({r \in Subs : sub[r].ticket > 0})

TypeOK ==
  /\ epoch \in 0..MaxRestarts
  /\ \A s \in Subs :
       /\ sub[s].life \in {"pool", "queued", "running", "waiting", "handback", "cancelled", "deleted"}
       /\ sub[s].box \in {"absent", "creating", "ready", "inuse", "paused", "removing", "removed"}
       /\ sub[s].cert \in {"valid", "expired"}
       /\ sub[s].users \subseteq Subs
       /\ sub[s].ticket \in 0..M
       /\ sub[s].ran \in {"none", "box", "waited", "failed", "home"}
       /\ sub[s].reason \in Reasons
       /\ sub[s].lost \in BOOLEAN

Init ==
  /\ epoch = 0
  /\ sub = [s \in Subs |-> Fresh]

\* Pool admits a held start: it takes the next ticket and asks for a box.
Admit(s) ==
  /\ sub[s].life = "pool"
  /\ sub[s].ticket = 0
  /\ sub[s].box = "absent"
  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.life = "queued", !.ticket = 1 + TicketCount]]
  /\ UNCHANGED epoch

\* A start asks for a box: the record (and session-derived name) is written BEFORE create. Creates run concurrently
\* up to the cap N (creating counts in InUseCount); a later ticket does not create while an earlier current ticket
\* is Waiting.
BeginCreate(s) ==
  /\ \/ sub[s].life = "queued"
     \/ Mutant = "heldBox" /\ sub[s].life = "pool"
  /\ sub[s].box = "absent"
  /\ \/ sub[s].ticket > 0
     \/ Mutant = "heldBox"
  /\ \/ InUseCount < N
     \/ Mutant = "noCap"
  /\ \/ ~EarlierWaiting(s)
     \/ Mutant = "jumpQueue"
  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT
        !.box = "creating",
        !.cert = "valid",
        !.record = (Mutant # "recordAfterCreate"),
        !.work = FALSE, !.pushed = FALSE, !.checked = FALSE, !.failed = FALSE, !.users = {}]]
  /\ UNCHANGED epoch

\* Mutant recordAfterCreate: the record is written from the create's answer, same server only.
RecordAfterCreate(s) ==
  /\ Mutant = "recordAfterCreate"
  /\ sub[s].box = "creating"
  /\ ~sub[s].record
  /\ epoch = 0
  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.record = TRUE]]
  /\ UNCHANGED epoch

\* A box that comes up for a subagent no longer live goes straight to removing (when it can be reaped).
CreateOk(s) ==
  /\ sub[s].box = "creating"
  /\ \/ (Live(s) \/ ~sub[s].record \/ Mutant = "noReaper")
          /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.box = "ready", !.cert = "valid", !.users = {s}]]
     \/ (~Live(s) /\ sub[s].record /\ Mutant # "noReaper")
          /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.box = "removing", !.cert = "valid", !.users = {}]]
  /\ UNCHANGED epoch

\* A failed create leaves no box; the start goes to the BACK of the queue: it takes a new ticket (the other current
\* tickets keep their order, shifted down past the hole) before it waits again. Tickets stay ranks 1..TicketCount.
CreateFail(s) ==
  /\ sub[s].box = "creating"
  /\ sub' = [r \in Subs |->
       IF r = s
       THEN IF sub[s].ticket = 0
            THEN [sub[r] EXCEPT !.box = "absent", !.record = FALSE, !.users = {}, !.failed = FALSE]
            ELSE [sub[r] EXCEPT !.box = "absent", !.record = FALSE, !.users = {}, !.failed = FALSE, !.ticket = TicketCount]
       ELSE IF sub[s].ticket > 0 /\ sub[r].ticket > sub[s].ticket
            THEN [sub[r] EXCEPT !.ticket = sub[r].ticket - 1]
            ELSE sub[r]]
  /\ UNCHANGED epoch

\* The server knows the box from its record (written before create), or adopts it after a restart.
Running(s) ==
  /\ sub[s].life = "queued"
  /\ sub[s].box \in {"ready", "inuse", "paused"}
  /\ sub[s].record
  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.life = "running"]]
  /\ UNCHANGED epoch

Wait(s) ==
  /\ sub[s].life = "running"
  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.life = "waiting"]]
  /\ UNCHANGED epoch

Wake(s) ==
  /\ sub[s].life = "waiting"
  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.life = "running"]]
  /\ UNCHANGED epoch

\* A tool call: in its box when ready and the certificate is valid; else it waits or fails with a
\* named reason. Mutant localFallback runs it on the home host instead.
Tool(s) ==
  /\ sub[s].life \in {"queued", "running", "waiting"}
  /\ \/ (sub[s].box \in {"ready", "inuse"} /\ sub[s].cert = "valid")
          /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.box = "inuse", !.ran = "box",
                                                       !.reason = "none", !.work = TRUE]]
     \/ (~(sub[s].box \in {"ready", "inuse"} /\ sub[s].cert = "valid") /\ Mutant = "localFallback")
          /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.ran = "home", !.reason = "none"]]
     \/ (~(sub[s].box \in {"ready", "inuse"} /\ sub[s].cert = "valid") /\ Mutant # "localFallback")
          /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT
                !.ran = (IF sub[s].box \in {"creating", "ready", "inuse", "paused"} THEN "waited" ELSE "failed"),
                !.reason = (IF sub[s].box = "creating" THEN "box-creating"
                            ELSE IF sub[s].box = "paused" THEN "box-paused"
                            ELSE IF sub[s].box = "absent" THEN "box-not-ready"
                            ELSE "cert-expired")]]
  /\ UNCHANGED epoch

Pause(s) ==
  /\ sub[s].box \in {"ready", "inuse"}
  /\ sub[s].life \in {"running", "waiting"}
  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.box = "paused"]]
  /\ UNCHANGED epoch

Resume(s) ==
  /\ sub[s].box = "paused"
  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.box = "ready"]]
  /\ UNCHANGED epoch

ExpireCert(s) ==
  /\ sub[s].box \in {"ready", "inuse", "paused"}
  /\ sub[s].cert = "valid"
  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.cert = "expired"]]
  /\ UNCHANGED epoch

RenewCert(s) ==
  /\ sub[s].box \in {"ready", "inuse", "paused"}
  /\ sub[s].cert = "expired"
  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.cert = "valid"]]
  /\ UNCHANGED epoch

\* A live subagent finishes: its box starts removing now (when the record lets the reaper name it).
HandBack(s) ==
  /\ sub[s].life \in {"running", "waiting"}
  /\ ~(Mutant = "recordAfterCreate" /\ epoch = 0 /\ ~sub[s].record /\ sub[s].box \in {"creating", "ready", "inuse", "paused"})

  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.life = "handback", !.work = TRUE,
                                             !.box = (IF sub[s].box \in {"ready", "inuse", "paused"} /\ sub[s].record /\ Mutant # "noReaper" THEN "removing" ELSE sub[s].box),
                                             !.users = (IF sub[s].box \in {"ready", "inuse", "paused"} /\ sub[s].record /\ Mutant # "noReaper" THEN {} ELSE sub[s].users)]]
  /\ UNCHANGED epoch

Cancel(s) ==
  /\ sub[s].life \in {"pool", "queued", "running", "waiting"}
  /\ ~(Mutant = "recordAfterCreate" /\ epoch = 0 /\ ~sub[s].record /\ sub[s].box \in {"creating", "ready", "inuse", "paused"})

  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.life = "cancelled",
                                             !.box = (IF sub[s].box \in {"ready", "inuse", "paused"} /\ sub[s].record /\ Mutant # "noReaper" THEN "removing" ELSE sub[s].box),
                                             !.users = (IF sub[s].box \in {"ready", "inuse", "paused"} /\ sub[s].record /\ Mutant # "noReaper" THEN {} ELSE sub[s].users)]]
  /\ UNCHANGED epoch

\* The branch is pushed and the request file written inside the box; the box still exists while removing.
Push(s) ==
  /\ sub[s].box = "removing"
  /\ sub[s].work
  /\ ~sub[s].pushed
  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.pushed = TRUE]]
  /\ UNCHANGED epoch

\* The check that what must leave the box has left (pushed branch and request file).
CheckLeft(s) ==
  /\ sub[s].box = "removing"
  /\ ~sub[s].checked
  /\ (~sub[s].work \/ sub[s].pushed)
  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.checked = TRUE]]
  /\ UNCHANGED epoch

RemoveOk(s) ==
  /\ sub[s].box = "removing"
  /\ \/ sub[s].checked
     \/ Mutant = "removeUnchecked"
  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.box = "removed", !.record = FALSE,
                                                  !.users = {}, !.failed = FALSE]]
  /\ UNCHANGED epoch

RemoveFail(s) ==
  /\ sub[s].box = "removing"
  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.failed = TRUE]]
  /\ UNCHANGED epoch

SessionDeleted(s) ==
  /\ sub[s].life \in {"pool", "queued", "running", "waiting", "handback", "cancelled"}
  /\ ~(Mutant = "recordAfterCreate" /\ epoch = 0 /\ ~sub[s].record /\ sub[s].box \in {"creating", "ready", "inuse", "paused"})

  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.life = "deleted",
                                             !.box = (IF sub[s].box \in {"ready", "inuse", "paused"} /\ sub[s].record /\ Mutant # "noReaper" THEN "removing" ELSE sub[s].box),
                                             !.users = (IF sub[s].box \in {"ready", "inuse", "paused"} /\ sub[s].record /\ Mutant # "noReaper" THEN {} ELSE sub[s].users)]]
  /\ UNCHANGED epoch

\* Mutant reuseBox: a new subagent takes over a finished subagent's box before it is removed.
Reuse(t, s) ==
  /\ Mutant = "reuseBox"
  /\ t # s
  /\ sub[t].life = "queued"
  /\ sub[t].box = "absent"
  /\ sub[s].box = "removing"
  /\ sub' = [sub EXCEPT ![s].users = {s, t}, ![t].life = "running"]
  /\ UNCHANGED epoch

\* The server restarts: it forgets everything but its durable record; boxes live on.
\* The lost-box reaper: a box of this home that the DURABLE record does not name is removed (its record was lost).
\* A supervisor's memory is not the record: another supervisor over the same record may have made the box.
ReapLost(s) ==
  /\ sub[s].box \in {"creating", "ready", "inuse", "paused"}
  /\ \/ ~sub[s].record
     \/ Mutant = "staleReap"
  /\ sub' = [sub EXCEPT ![s] = [sub[s] EXCEPT !.box = "absent", !.users = {}, !.lost = (sub[s].lost \/ Live(s))]]
  /\ UNCHANGED epoch

Restart ==
  /\ epoch < MaxRestarts
  /\ epoch' = epoch + 1
  /\ sub' = [s \in Subs |-> [sub[s] EXCEPT
          !.life = (IF sub[s].life \in {"queued", "running", "waiting"} THEN "queued" ELSE sub[s].life)]]

Next ==
  \/ \E s \in Subs : Admit(s)
  \/ \E s \in Subs : BeginCreate(s)
  \/ \E s \in Subs : RecordAfterCreate(s)
  \/ \E s \in Subs : CreateOk(s)
  \/ \E s \in Subs : CreateFail(s)
  \/ \E s \in Subs : Running(s)
  \/ \E s \in Subs : Wait(s)
  \/ \E s \in Subs : Wake(s)
  \/ \E s \in Subs : Tool(s)
  \/ \E s \in Subs : Pause(s)
  \/ \E s \in Subs : Resume(s)
  \/ \E s \in Subs : ExpireCert(s)
  \/ \E s \in Subs : RenewCert(s)
  \/ \E s \in Subs : HandBack(s)
  \/ \E s \in Subs : Cancel(s)
  \/ \E s \in Subs : Push(s)
  \/ \E s \in Subs : CheckLeft(s)
  \/ \E s \in Subs : RemoveOk(s)
  \/ \E s \in Subs : RemoveFail(s)
  \/ \E s \in Subs : SessionDeleted(s)
  \/ \E s \in Subs, t \in Subs : Reuse(t, s)
  \/ \E s \in Subs : ReapLost(s)
  \/ Restart

Spec == Init /\ [][Next]_vars
  /\ \A s \in Subs :
       WF_vars(CreateOk(s)) /\ WF_vars(Resume(s)) /\ WF_vars(Push(s)) /\ WF_vars(CheckLeft(s))
       /\ WF_vars(RemoveOk(s))

\* No box outlives its subagent: a box with no live subagent is already removing.
NoOrphanBox ==
  \A s \in Subs : ~Live(s) => sub[s].box \notin {"ready", "inuse", "paused"}

\* A boxed subagent runs no tool anywhere but its box; while its box is not ready a call waits
\* or fails with a named reason, never on the home host.
NoBoxlessRun ==
  /\ \A s \in Subs : sub[s].ran # "home"
  /\ \A s \in Subs : (sub[s].ran = "waited" \/ sub[s].ran = "failed") => sub[s].reason # "none"

\* At most N boxes exist or are being created; creates run concurrently up to N. Over CURRENT tickets, no start holds
\* or is creating a box while a start with an earlier current ticket is waiting at the cap. A failed create takes a
\* new ticket at the back before waiting again (CreateFail), so an old queue position cannot stay in front.
CapHolds ==
  /\ InUseCount <= N
  /\ \A s \in Subs, t \in Subs :
       (sub[s].ticket > 0 /\ sub[s].ticket < sub[t].ticket /\ Waiting(s) /\ Exists(sub[t].box)) => FALSE

\* A subagent held by the pool has no box yet (the pool holds before admission).
HeldStartsHoldNoBox ==
  \A s \in Subs :
    sub[s].life = "pool" => sub[s].box = "absent" /\ ~sub[s].record /\ sub[s].users = {}

\* One box, one subagent: never shared, never reused across subagents (a snapshot is the only share).
OneBoxOneSubagent ==
  \A s \in Subs : sub[s].users \subseteq {s}

\* A removed box passed the pushed-branch/request-file check; a failed removal stays visible.
RemovedMeansRemoved ==
  /\ \A s \in Subs : sub[s].box = "removed" => sub[s].checked
  /\ \A s \in Subs : sub[s].failed => sub[s].box = "removing"

\* Negated witness: at most one create in flight, which a serializing design satisfies. The design must VIOLATE
\* this: two creates in flight at once is reachable (BoxPerSubagent.parallel-creates.design.cfg expects it).
NoTwoCreatesInFlight == Cardinality({s \in Subs : sub[s].box = "creating"}) <= 1

\* A box made for a live child is never removed by anyone but that child's end (never reaped as lost).
LiveBoxNeverReaped ==
  \A s \in Subs : ~sub[s].lost

\* A removal that failed is retried until the box is gone.
OrphansRemoved ==
  \A s \in Subs : (sub[s].box = "removing") ~> (sub[s].box = "removed")
=============================================================================
