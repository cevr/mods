----------------------------- MODULE JobFrontier -----------------------------
(*
 * Frontier FIFO and whole-pool exclusivity admission model
 * (mods/wake/job.ts, process/checks.ts, process/readiness.ts).
 *
 * Whole-pool exclusivity needs half the managed pool available, not zero
 * ambient work. Two slots bound the FIFO witness: lower ambient pressure to
 * the floor, drain an older lease, and grant the waiter within its deadline.
 *
 * Check: bun scripts/spec.ts mods/wake/JobFrontier.tla
 *
 * @reads mods/wake/job.ts mods/wake/process/checks.ts mods/wake/process/readiness.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  Pools,
  MaxTickets,
  MaxNow,
  MaxTicks,
  CheckGuards

VARIABLES
  a,
  b,
  pool,
  outside,
  next,
  bypassed,
  now,
  missedTurn

vars == <<a, b, pool, outside, next, bypassed, now, missedTurn>>

RequestPhases == {"none", "queued", "running", "done", "refused", "expired"}
Widths == {0, 1, 4, 16}
\* Representative (width, allFactorsKnown) pairs covering sub-pool and super-pool widths, known and hidden.
FactorPairs == ({1, 4} \X {TRUE}) \cup ({1, 16} \X {FALSE})

Empty == [
  phase |-> "none",
  ticket |-> 0,
  realWidth |-> 0,
  charge |-> 0,
  exclusive |-> FALSE,
  feasible |-> FALSE,
  deadline |-> 0
]

Min(x, y) == IF x < y THEN x ELSE y
Max(x, y) == IF x > y THEN x ELSE y
Waiting(r) == r.phase = "queued"
Held(r) == r.phase = "running"
Done(r) == [Empty EXCEPT !.phase = "done"]
Running(r) == [r EXCEPT !.phase = "running"]
Ordered(r, pred) == ~Waiting(pred) \/ r.ticket < pred.ticket
Used(r) == IF Held(r) THEN r.charge ELSE 0

Grantable(r, peer, p, cap) ==
  /\ Waiting(r)
  /\ r.feasible
  /\ r.charge > 0
  /\ Ordered(r, peer)
  /\ IF r.charge = p
     THEN ~Held(peer) /\ 2 * cap >= p
     ELSE r.charge + Used(peer) <= cap
  /\ (~Held(peer) \/ ~(r.exclusive \/ peer.exclusive))

MakeRequest(ticket, width, p, feasible, exclusive, deadline, charge) ==
  IF ~feasible THEN [Empty EXCEPT !.phase = "refused"]
  ELSE [
    phase |-> "queued",
    ticket |-> ticket,
    realWidth |-> width,
    charge |-> charge,
    exclusive |-> exclusive,
    feasible |-> TRUE,
    deadline |-> deadline
  ]

Eligible(r, p) ==
  /\ (r.phase # "refused" \/ r.ticket = 0)
  /\ (~(Waiting(r) \/ Held(r)) \/ (r.charge >= Min(r.realWidth, p) /\ r.charge <= p /\ r.feasible))

HasWitness(r, peer, p) ==
  IF ~Waiting(r) THEN TRUE
  ELSE IF Waiting(peer) /\ peer.ticket < r.ticket THEN
    Grantable(peer, r, p, p) /\ Grantable(r, Done(Running(peer)), p, p)
  ELSE Grantable(r, Done(peer), p, p)

AtFloor(r, p) ==
  ~(Waiting(r) /\ r.charge = p) \/ Grantable(r, Empty, p, p - 1)

ExpireAt(r, at) ==
  IF Waiting(r) /\ r.deadline <= at THEN [Empty EXCEPT !.phase = "expired"] ELSE r

Missed(older, peer, res, p, free) ==
  Grantable(older, peer, p, free) /\ Waiting(res)

RequestRecords == [
  phase: RequestPhases,
  ticket: 0..(MaxTickets + 1),
  realWidth: Widths,
  charge: 0..3,
  exclusive: BOOLEAN,
  feasible: BOOLEAN,
  deadline: 0..(MaxNow + 3)
]

TypeOK ==
  /\ a \in RequestRecords
  /\ b \in RequestRecords
  /\ pool \in Pools
  /\ outside \in 0..2
  /\ next \in 1..(MaxTickets + 1)
  /\ bypassed \in BOOLEAN
  /\ now \in 0..MaxNow
  /\ missedTurn \in BOOLEAN

Init ==
  /\ a = Empty
  /\ b = Empty
  /\ pool \in Pools
  /\ outside = 0
  /\ next = 1
  /\ bypassed = FALSE
  /\ now = 0
  /\ missedTurn = FALSE

Post(first, factor, fits, exclusive) ==
  LET prev == IF first THEN a ELSE b
      width == IF fits THEN factor[1] ELSE 1
      allKnown == factor[2]
      charge == IF allKnown THEN Min(pool, factor[1]) ELSE pool
      row == MakeRequest(next, width, pool, fits, exclusive, now + 3, charge)
      nextTicket == IF fits THEN next + 1 ELSE next
  IN /\ ~(Waiting(prev) \/ Held(prev))
     /\ next <= MaxTickets
     /\ a' = IF first THEN row ELSE a
     /\ b' = IF first THEN b ELSE row
     /\ next' = nextTicket
     /\ UNCHANGED <<pool, outside, bypassed, now, missedTurn>>

Pressure(out) ==
  /\ outside' = out
  /\ UNCHANGED <<a, b, pool, next, bypassed, now, missedTurn>>

\* A host turn runs deadline expiry and FIFO allocation together.
Tick ==
  /\ now < MaxTicks
  /\ LET at == now + 1
         ea == ExpireAt(a, at)
         eb == ExpireAt(b, at)
         cap == pool - outside
         na == IF Grantable(ea, eb, pool, cap) THEN Running(ea) ELSE ea
         nb == IF Grantable(eb, na, pool, cap) THEN Running(eb) ELSE eb
     IN /\ now' = at
        /\ a' = na
        /\ b' = nb
        /\ missedTurn' = (Missed(ea, eb, na, pool, cap) \/ Missed(eb, ea, nb, pool, cap))
        /\ UNCHANGED <<pool, outside, next, bypassed>>

GrantA ==
  /\ Grantable(a, b, pool, pool - outside)
  /\ a' = Running(a)
  /\ UNCHANGED <<b, pool, outside, next, bypassed, now, missedTurn>>

GrantB ==
  /\ Grantable(b, a, pool, pool - outside)
  /\ b' = Running(b)
  /\ UNCHANGED <<a, pool, outside, next, bypassed, now, missedTurn>>

FinishA ==
  /\ Held(a)
  /\ a' = Done(a)
  /\ UNCHANGED <<b, pool, outside, next, bypassed, now, missedTurn>>

FinishB ==
  /\ Held(b)
  /\ b' = Done(b)
  /\ UNCHANGED <<a, pool, outside, next, bypassed, now, missedTurn>>

\* Mutants (enabled when CheckGuards = FALSE).
MutantImmortal ==
  /\ ~CheckGuards
  /\ ~(Waiting(a) \/ Held(a))
  /\ a' = [Empty EXCEPT !.phase = "queued", !.realWidth = 1, !.charge = 1, !.deadline = now + 3]
  /\ UNCHANGED <<b, pool, outside, next, bypassed, now, missedTurn>>

MutantCollapsedFactors ==
  /\ ~CheckGuards
  /\ ~(Waiting(a) \/ Held(a))
  /\ a' = MakeRequest(next, 16, pool, TRUE, FALSE, now + 3, 1)
  /\ UNCHANGED <<b, pool, outside, next, bypassed, now, missedTurn>>

MutantJumpedWaiter ==
  /\ ~CheckGuards
  /\ Waiting(a)
  /\ Waiting(b)
  /\ a.ticket < b.ticket
  /\ b' = Running(b)
  /\ bypassed' = TRUE
  /\ UNCHANGED <<a, pool, outside, next, now, missedTurn>>

MutantIgnoredWaitDeadline ==
  /\ ~CheckGuards
  /\ Waiting(a)
  /\ a.deadline <= MaxNow
  /\ now' = a.deadline
  /\ UNCHANGED <<a, b, pool, outside, next, bypassed, missedTurn>>

MutantSkippedEligibleTurn ==
  /\ ~CheckGuards
  /\ now < MaxNow
  /\ LET cap == pool - outside
     IN /\ Grantable(a, b, pool, cap)
        /\ ExpireAt(a, now + 1) = a
        /\ now' = now + 1
        /\ missedTurn' = Missed(a, b, a, pool, cap)
        /\ UNCHANGED <<a, b, pool, outside, next, bypassed>>

Next ==
  \/ \E first \in BOOLEAN, factor \in FactorPairs, fits \in BOOLEAN, excl \in BOOLEAN :
       Post(first, factor, fits, excl)
  \/ \E out \in {0, 1, 2} : Pressure(out)
  \/ Tick
  \/ GrantA
  \/ GrantB
  \/ FinishA
  \/ FinishB
  \/ MutantImmortal
  \/ MutantCollapsedFactors
  \/ MutantJumpedWaiter
  \/ MutantIgnoredWaitDeadline
  \/ MutantSkippedEligibleTurn

Spec == Init /\ [][Next]_vars

RequestsEligible == Eligible(a, pool) /\ Eligible(b, pool)
WaitersHaveWitness == HasWitness(a, b, pool) /\ HasWitness(b, a, pool)
WholePoolAtFloor == AtFloor(a, pool) /\ AtFloor(b, pool)
WithinPoolCapacity == Used(a) + Used(b) <= pool
FifoNotBypassed == ~bypassed
NoMissedEligibleTurn == ~missedTurn
WaitingWithinDeadline == (~Waiting(a) \/ a.deadline > now) /\ (~Waiting(b) \/ b.deadline > now)
ExclusiveHoldsAlone == ~(Held(a) /\ Held(b)) \/ ~(a.exclusive \/ b.exclusive)

Safe ==
  /\ RequestsEligible
  /\ WaitersHaveWitness
  /\ WholePoolAtFloor
  /\ WithinPoolCapacity
  /\ FifoNotBypassed
  /\ NoMissedEligibleTurn
  /\ WaitingWithinDeadline
  /\ ExclusiveHoldsAlone
================================================================================
