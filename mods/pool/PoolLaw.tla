------------------------------ MODULE PoolLaw ------------------------------
(*
 * One pool law for every provider (mods/pool/SPEC.md): placement of starts on
 * two accounts with hold lines, a model refusal, a hold and its one wake.
 *
 * An account is usable while its use is under its hold line and the pool does
 * not know it to refuse the model. A start goes on the usable account with
 * the least use (on a tie, the one not served last). An account that refuses
 * the model is remembered and the same start is placed again. With no usable
 * account the start is held until the earliest opening time and woken then.
 *
 * The mutant places on the host's active account (0) whenever it is usable:
 * the second account starves while it is usable.
 *
 * Check: bun scripts/spec.ts mods/pool/PoolLaw.tla
 *
 * @reads mods/pool/placement.ts mods/pool/accounts.ts mods/pool/pace.ts mods/pool/hold-wake.ts mods/pool/model.ts mods/acp-agent/admission.ts mods/pool/antigravity/logins.ts
 *)
EXTENDS Integers

CONSTANTS
  MaxStarts,
  Sticky

VARIABLES
  a,
  b,
  now,
  phase,
  on,
  last,
  until,
  woke,
  starts,
  sampled,
  pref

vars == <<a, b, now, phase, on, last, until, woke, starts, sampled, pref>>

Ids == {0, 1}
Line == 3
Horizon == 3

At(id) == IF id = 0 THEN a ELSE b
Usable(acc) == acc.use < Line /\ ~acc.known
Eligible == {id \in Ids : Usable(At(id))}

\* The law: the usable account with the least use; on a tie, the one not served last.
Best ==
  {id \in Eligible :
    \A o \in Eligible :
      \/ At(id).use < At(o).use
      \/ (At(id).use = At(o).use /\ (id = o \/ last # id))}

\* The mutant: the host's active account whenever it is usable.
Choice == IF Sticky /\ 0 \in Eligible THEN {0} ELSE Best

\* When the first account at its hold line opens: none refuses and is at its line at once in the seeds.
Opening(acc) == IF acc.use >= Line /\ ~acc.known THEN acc.opens ELSE Horizon + 1
Earliest == IF Opening(a) < Opening(b) THEN Opening(a) ELSE Opening(b)

Fresh(opens) == [use |-> 0, opens |-> opens, refuses |-> FALSE, known |-> FALSE, waited |-> 0, refused |-> 0]
Seeds(opens) == {
  Fresh(opens),
  [Fresh(opens) EXCEPT !.use = 2],
  [Fresh(opens) EXCEPT !.use = Line],
  [Fresh(opens) EXCEPT !.refuses = TRUE]
}

Valid(acc) ==
  /\ acc.use \in 0..Line
  /\ acc.opens \in 1..(Horizon + 1)
  /\ acc.refuses \in BOOLEAN
  /\ acc.known \in BOOLEAN
  /\ acc.waited \in 0..MaxStarts
  /\ acc.refused \in 0..MaxStarts

TypeOK ==
  /\ Valid(a)
  /\ Valid(b)
  /\ now \in 0..Horizon
  /\ phase \in {"idle", "placed", "held"}
  /\ on \in Ids
  /\ last \in {0, 1, 2}
  /\ until \in 0..(Horizon + 1)
  /\ woke \in 0..MaxStarts
  /\ starts \in 0..MaxStarts
  /\ sampled \in BOOLEAN
  /\ pref \subseteq Ids

Init ==
  /\ a = Fresh(1)
  /\ b = Fresh(2)
  /\ now = 0
  /\ phase = "idle"
  /\ on = 0
  /\ last = 2
  /\ until = 0
  /\ woke = 0
  /\ starts = 0
  /\ sampled = FALSE
  /\ pref = {}

\* Two accounts as a host finds them: usable, part used, at a hold line, refusing the model; never both refusing.
Sample ==
  /\ ~sampled
  /\ \E accA \in Seeds(1), accB \in Seeds(2) :
       /\ ~(accA.refuses /\ accB.refuses)
       /\ a' = accA
       /\ b' = accB
  /\ sampled' = TRUE
  /\ UNCHANGED <<now, phase, on, last, until, woke, starts, pref>>

\* A start is placed on a usable account, or held until the earliest opening when none is.
Place ==
  /\ sampled
  /\ phase = "idle"
  /\ starts < MaxStarts
  /\ IF Eligible = {}
     THEN /\ phase' = "held"
          /\ until' = Earliest
          /\ UNCHANGED on
     ELSE /\ \E id \in Choice : on' = id
          /\ phase' = "placed"
          /\ UNCHANGED until
  /\ pref' = Best
  /\ UNCHANGED <<a, b, now, last, woke, starts, sampled>>

Refused(acc) == [acc EXCEPT !.known = TRUE, !.refused = acc.refused + 1]
\* Served: its use grows; reaching its hold line, it opens after now.
Served(acc) == [acc EXCEPT !.use = acc.use + 1, !.waited = 0, !.opens = IF acc.use + 1 >= Line THEN now + 1 ELSE acc.opens]
\* Passed over: it waits one more start if the law preferred it at this placement, else it was not waiting.
Passed(acc, id) == [acc EXCEPT !.waited = IF id \in pref THEN acc.waited + 1 ELSE 0]

\* The provider answers: a refusal is remembered and the same start is placed again; else the start is served.
Answer ==
  /\ phase = "placed"
  /\ IF At(on).refuses
     THEN /\ a' = IF on = 0 THEN Refused(a) ELSE a
          /\ b' = IF on = 1 THEN Refused(b) ELSE b
          /\ UNCHANGED <<last, starts, woke>>
     ELSE /\ a' = IF on = 0 THEN Served(a) ELSE Passed(a, 0)
          /\ b' = IF on = 1 THEN Served(b) ELSE Passed(b, 1)
          /\ last' = on
          /\ starts' = starts + 1
          /\ woke' = 0
  /\ phase' = "idle"
  /\ UNCHANGED <<now, on, until, sampled, pref>>

Opened(acc, at) == IF acc.use >= Line /\ acc.opens = at THEN [acc EXCEPT !.use = 0] ELSE acc

\* The clock moves, each account at its hold line opening at its time; never past a held start's time before its wake.
Tick ==
  /\ sampled
  /\ now < Horizon
  /\ ~(phase = "held" /\ now >= until)
  /\ now' = now + 1
  /\ a' = Opened(a, now + 1)
  /\ b' = Opened(b, now + 1)
  /\ UNCHANGED <<phase, on, last, until, woke, starts, sampled, pref>>

\* The held start is woken at its time: it is placed again.
Wake ==
  /\ phase = "held"
  /\ now >= until
  /\ phase' = "idle"
  /\ woke' = woke + 1
  /\ UNCHANGED <<a, b, now, on, last, until, starts, sampled, pref>>

Next ==
  \/ Sample
  \/ Place
  \/ Answer
  \/ Tick
  \/ Wake

Spec == Init /\ [][Next]_vars

\* (b) A start is never placed on an account at its hold line, or on one known to refuse the model.
OnUsable == phase = "placed" => Usable(At(on))
\* (c) A refusal is remembered: an account refuses a model once.
RefusedOnce == a.refused <= 1 /\ b.refused <= 1
\* (a) Neither account starves while usable: the account the law prefers is passed over at most once (a first tie).
NoStarve == a.waited <= 1 /\ b.waited <= 1
\* (d) A start is held only while no account is usable: its time is the earliest opening, never a later one.
HeldUntilEarliest == (phase = "held" /\ now < until) => Eligible = {}
\* (d) Woken once, at its time: not never (the clock does not pass it), not twice.
WokenOnce == woke <= 1 /\ (phase = "held" => now <= until)

Safe == TypeOK /\ OnUsable /\ RefusedOnce /\ NoStarve /\ HeldUntilEarliest /\ WokenOnce
================================================================================