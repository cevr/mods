-------------------------------- MODULE Batch --------------------------------
(*
 * Wakes folded into the automation store: the fires of one session's rows,
 * batched. Three rows ("a" and "b" due at tick 1, "c" at tick 2), one session
 * inbox, one server that may stop anywhere and start again.
 *
 * The promise (owner, 2026-12-06: "intersecting automations can just be
 * printed out all at once ... we can just kind of batch"): rows due together
 * arrive as ONE message naming them all; each row's fire is named once, also
 * across a stop between the delivery and the mark; a refused delivery is owed
 * until it goes; a row is marked fired only once its message is in the inbox.
 *
 * Steps, each atomic in the design:
 *   Advance  time passes (server up or down);
 *   Claim    the tick takes every due row not yet marked as one durable batch;
 *   Deliver  the batch goes to the inbox under an id its claim fixes (the host
 *            stores a message id once, so a second delivery adds nothing);
 *   MarkRow  a delivered row is marked fired (the row's run ends done);
 *   Close    the batch, all marked, is dropped;
 *   Refuse   the session refuses the delivery (archived): the batch stays owed;
 *   Crash / Start  the server stops and starts; what is durable stays.
 *
 * Mutant modes:
 *   "none"          - the design this spec asks for
 *   "markFirst"     - rows are marked before the delivery, the batch held in
 *                     memory: a stop between the two loses the fire
 *   "perRow"        - each row is delivered as its own message: N messages
 *   "volatileClaim" - delivery before mark, but the batch is only in memory: a
 *                     stop after the delivery names a row again in a new batch
 *   "dropRefused"   - a refused delivery ends its rows (upstream's own `at`
 *                     row: failed, done, never run again)
 *
 * Check: bun scripts/spec.ts mods/wake/Batch.tla
 *
 * @reads mods/wake/model.ts mods/wake/wake.ts mods/wake/message.ts mods/wake/opencode/courier.ts cmd/wake/server.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANT Mutant

VARIABLES
  tick,
  up,
  mark,
  claim,
  inbox,
  refusals

vars == <<tick, up, mark, claim, inbox, refusals>>

Rows == {"a", "b", "c"}
MaxTick == 2
MaxRefusals == 1
Due(r) == IF r = "c" THEN 2 ELSE 1

\* The rows a tick owes the session: due, and not marked fired.
Owed == {r \in Rows : Due(r) <= tick /\ ~mark[r]}
Named(r) == \E m \in inbox : r \in m
Delivered(r) == IF Mutant = "perRow" THEN {r} \in inbox ELSE claim \in inbox

TypeOK ==
  /\ tick \in 0..MaxTick
  /\ up \in BOOLEAN
  /\ mark \in [Rows -> BOOLEAN]
  /\ claim \subseteq Rows
  /\ inbox \subseteq SUBSET Rows
  /\ refusals \in 0..MaxRefusals

Init ==
  /\ tick = 0
  /\ up = TRUE
  /\ mark = [r \in Rows |-> FALSE]
  /\ claim = {}
  /\ inbox = {}
  /\ refusals = 0

\* Time passes, whether a server runs or not.
Advance ==
  /\ tick < MaxTick
  /\ tick' = tick + 1
  /\ UNCHANGED <<up, mark, claim, inbox, refusals>>

\* The tick takes every owed row as one batch.
Claim ==
  /\ up
  /\ claim = {}
  /\ Owed # {}
  /\ claim' = Owed
  /\ UNCHANGED <<tick, up, mark, inbox, refusals>>

\* One message for the batch; its id is the claim's, so a delivery after a stop adds nothing (markFirst mutant: only
\* once every row of it is marked).
Deliver ==
  /\ Mutant # "perRow"
  /\ up
  /\ claim # {}
  /\ (Mutant = "markFirst" => \A r \in claim : mark[r])
  /\ inbox' = inbox \cup {claim}
  /\ UNCHANGED <<tick, up, mark, claim, refusals>>

\* perRow mutant: a message for each row.
DeliverRow(r) ==
  /\ Mutant = "perRow"
  /\ up
  /\ r \in claim
  /\ inbox' = inbox \cup {{r}}
  /\ UNCHANGED <<tick, up, mark, claim, refusals>>

\* A row is marked fired once its message is in the inbox (markFirst mutant: before).
MarkRow(r) ==
  /\ up
  /\ r \in claim
  /\ ~mark[r]
  /\ (Mutant = "markFirst" \/ Delivered(r))
  /\ mark' = [mark EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<tick, up, claim, inbox, refusals>>

\* The batch is done with: every row of it delivered and marked.
Close ==
  /\ up
  /\ claim # {}
  /\ \A r \in claim : mark[r] /\ Delivered(r)
  /\ claim' = {}
  /\ UNCHANGED <<tick, up, mark, inbox, refusals>>

\* The session refuses the delivery: the batch stays owed and goes again.
Refuse ==
  /\ Mutant # "dropRefused"
  /\ up
  /\ claim # {}
  /\ claim \notin inbox
  /\ refusals < MaxRefusals
  /\ refusals' = refusals + 1
  /\ UNCHANGED <<tick, up, mark, claim, inbox>>

\* dropRefused mutant: the refused rows end, as upstream's failed `at` row does.
RefuseDrop ==
  /\ Mutant = "dropRefused"
  /\ up
  /\ claim # {}
  /\ claim \notin inbox
  /\ refusals < MaxRefusals
  /\ refusals' = refusals + 1
  /\ mark' = [r \in Rows |-> mark[r] \/ r \in claim]
  /\ claim' = {}
  /\ UNCHANGED <<tick, up, inbox>>

\* The server stops anywhere. The claim is durable (markFirst, volatileClaim mutants: it is memory, and goes).
Crash ==
  /\ up
  /\ up' = FALSE
  /\ claim' = IF Mutant \in {"markFirst", "volatileClaim"} THEN {} ELSE claim
  /\ UNCHANGED <<tick, mark, inbox, refusals>>

Start ==
  /\ ~up
  /\ up' = TRUE
  /\ UNCHANGED <<tick, mark, claim, inbox, refusals>>

Next ==
  \/ Advance
  \/ Claim
  \/ Deliver
  \/ \E r \in Rows : DeliverRow(r)
  \/ \E r \in Rows : MarkRow(r)
  \/ Close
  \/ Refuse
  \/ RefuseDrop
  \/ Crash
  \/ Start

Spec == Init /\ [][Next]_vars

\* One fire is named in one message, also across a stop (W1).
FiredOnce == \A r \in Rows : Cardinality({m \in inbox : r \in m}) <= 1

\* A row marked fired is in the inbox, or still owed by a batch that survives a stop (W2, and no mark before the delivery).
NeverLost == \A r \in Rows : mark[r] => (Named(r) \/ r \in claim)

\* Rows due together arrive in one message (BATCH).
DueTogetherOneMessage ==
  \A m1 \in inbox : \A m2 \in inbox : \A r1 \in m1 : \A r2 \in m2 : Due(r1) = Due(r2) => m1 = m2

\* No row is named before it is due.
NeverEarly == \A m \in inbox : \A r \in m : Due(r) <= tick

\* Witnesses (Batch.witness.cfg expects each broken): the stop between a delivery and its marks is reached, and
\* so is the end with every row delivered and marked.
CrashWindowNeverSeen == ~(~up /\ claim # {} /\ claim \in inbox /\ \E r \in claim : ~mark[r])
NeverAllFired == ~(\A r \in Rows : mark[r] /\ Named(r))
=============================================================================
