------------------------------ MODULE MonthLift ------------------------------
(*
 * A push that names a pool's month lifts that pool's month spend-evenly line
 * (mods/pool/push.ts `Push.month`, pace.ts `liftMonth`), beside the even lines
 * DynamicPace models. Two pools, one account each; an account may be past its
 * month line, at its 5-hour hold line, or at a limit the provider reports (a
 * hard limit). A start or a request on an account is admitted only when it is
 * at no 5-hour line and no hard limit, and its month is under its line or
 * lifted: lifted only while an active, unended push names that pool's month.
 * Pushes start (naming any set of pools' months, the empty set a weekly-only
 * push), end by the owner, or run out at their end time.
 *
 * `last` is the newest admission as it happened: the account's lines and the
 * push as they stood then (in force and naming a month, naming this pool's,
 * before its end time), so every invariant reads each admission once.
 *
 * Mutant (one per guard): "weekly" lets any active push lift the month;
 * "noend" lets a push lift past its end time; "short" lets a lift pass the
 * 5-hour line; "hard" lets it pass a provider's limit; "other" lets a push that
 * names one pool's month lift every pool's.
 *
 * Check: bun scripts/spec.ts mods/pool/MonthLift.tla
 *
 * @reads mods/pool/pace.ts mods/pool/push.ts mods/pool/model.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  MaxTime,
  Mutant

VARIABLES
  now,
  push,
  past,
  short,
  hard,
  last

vars == <<now, push, past, short, hard, last>>

Pools == {"go", "other"}
NoPush == [active |-> FALSE, month |-> {}, ends |-> 0]
NoRun == [pool |-> "none", past |-> FALSE, short |-> FALSE, hard |-> FALSE, active |-> FALSE, named |-> FALSE, timely |-> FALSE]

\* A push in force now: started, not ended by the owner, and before its end time (the "noend" mutant ignores the time).
InForce == push.active /\ (now < push.ends \/ Mutant = "noend")

\* The month line of pool p is lifted: by a push in force that names p's month.
Lifted(p) ==
  CASE Mutant = "weekly" -> InForce
    [] Mutant = "other" -> InForce /\ push.month # {}
    [] OTHER -> InForce /\ p \in push.month

\* Admitted: under the 5-hour line, under every hard limit, and the month under its line or lifted.
Eligible(p) ==
  /\ (~short[p] \/ (Mutant = "short" /\ Lifted(p)))
  /\ (~hard[p] \/ (Mutant = "hard" /\ Lifted(p)))
  /\ (~past[p] \/ Lifted(p))

TypeOK ==
  /\ now \in 0..MaxTime
  /\ push.active \in BOOLEAN
  /\ push.month \subseteq Pools
  /\ push.ends \in 0..(MaxTime + 2)
  /\ past \in [Pools -> BOOLEAN]
  /\ short \in [Pools -> BOOLEAN]
  /\ hard \in [Pools -> BOOLEAN]
  /\ last.pool \in Pools \cup {"none"}

Init ==
  /\ now = 0
  /\ push = NoPush
  /\ past \in [Pools -> BOOLEAN]
  /\ short \in [Pools -> BOOLEAN]
  /\ hard \in [Pools -> BOOLEAN]
  /\ last = NoRun

\* Time passes: a push past its end time no longer lifts anything.
Tick ==
  /\ now < MaxTime
  /\ now' = now + 1
  /\ UNCHANGED <<push, past, short, hard, last>>

\* The owner starts a push naming some pools' months (none: a weekly-only push), for one or two steps.
StartPush ==
  /\ \E months \in SUBSET Pools, span \in 1..2 : push' = [active |-> TRUE, month |-> months, ends |-> now + span]
  /\ UNCHANGED <<now, past, short, hard, last>>

\* The owner ends the push.
EndPush ==
  /\ push.active
  /\ push' = NoPush
  /\ UNCHANGED <<now, past, short, hard, last>>

\* A reading moves an account's lines.
Read ==
  /\ \E p \in Pools, m, s, h \in BOOLEAN :
       /\ past' = [past EXCEPT ![p] = m]
       /\ short' = [short EXCEPT ![p] = s]
       /\ hard' = [hard EXCEPT ![p] = h]
  /\ UNCHANGED <<now, push, last>>

\* A start or a request goes out on an eligible account.
Admit ==
  /\ \E p \in Pools :
       /\ Eligible(p)
       /\ last' = [pool |-> p, past |-> past[p], short |-> short[p], hard |-> hard[p], active |-> push.active /\ push.month # {}, named |-> p \in push.month, timely |-> now < push.ends]
  /\ UNCHANGED <<now, push, past, short, hard>>

Next == Tick \/ StartPush \/ EndPush \/ Read \/ Admit

Spec == Init /\ [][Next]_vars

\* An account past its month line is admitted only under a push in force that names a month.
NoLiftWithoutMonthPush == last.past => last.active

\* ... that names the month of that account's own pool.
OwnPool == last.past => last.named

\* ... and before the push's end: the lift ends with the push.
LiftEndsWithPush == last.past => last.timely

\* The 5-hour hold line is never passed, lifted or not.
NeverPastShort == ~last.short

\* Nor a limit the provider reports.
NeverPastHard == ~last.hard
=============================================================================
