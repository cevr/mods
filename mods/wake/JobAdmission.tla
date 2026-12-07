----------------------------- MODULE JobAdmission -----------------------------
(*
 * Bounded CPU / protected-supply, tenant, device, boot and generation lease
 * admission model (mods/wake/job.ts, job-event.ts, process/runner.ts).
 *
 * Two core-equivalents remain protected and never allocated to managed tenants.
 * Tenants A and B contend for the same device; Other uses a disjoint device.
 *
 * Check: bun scripts/spec.ts mods/wake/JobAdmission.tla
 *
 * @reads mods/wake/job.ts mods/wake/job-event.ts mods/wake/process/runner.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  Tiers,
  MaxNow,
  MaxGen,
  CheckGuards

VARIABLES
  now,
  tier,
  outside,
  disk,
  a,
  b,
  other,
  starts,
  badStart,
  waiting,
  letter,
  wakes,
  ack

vars == <<now, tier, outside, disk, a, b, other, starts, badStart, waiting, letter, wakes, ack>>

LeasePhases == {"none", "queued", "reserved", "running", "draining", "done"}
Letters == {"none", "owed", "delivered"}
LeaseRecords == [phase: LeasePhases, gen: 0..MaxGen, until: 0..(MaxNow + 1), live: BOOLEAN]
NewLease == [phase |-> "none", gen |-> 0, until |-> 0, live |-> FALSE]

Held(l) == l.phase \in {"reserved", "running", "draining"}
Charge(l) == IF Held(l) THEN 1 ELSE 0
Used == Charge(a) + Charge(b) + Charge(other)

\* Two protected core-equivalents, never allocated to these tenants.
CanReserve == disk /\ Used + outside + 2 < tier
CanStart == disk /\ Used + outside + 2 <= tier

Queued(l) == [l EXCEPT !.phase = "queued", !.gen = l.gen + 1]
Grant(l, at) == [l EXCEPT !.phase = "reserved", !.until = at + 1]
Begin(l) == [l EXCEPT !.phase = "running", !.live = TRUE]
Retired(l) == [l EXCEPT !.phase = "done", !.live = FALSE]

TypeOK ==
  /\ now \in 0..MaxNow
  /\ tier \in Tiers
  /\ outside \in 0..2
  /\ disk \in BOOLEAN
  /\ a \in LeaseRecords
  /\ b \in LeaseRecords
  /\ other \in LeaseRecords
  /\ starts \in 0..(MaxGen + 1)
  /\ badStart \in BOOLEAN
  /\ waiting \in BOOLEAN
  /\ letter \in Letters
  /\ wakes \in 0..2
  /\ ack \in BOOLEAN

Init ==
  /\ now = 0
  /\ tier \in Tiers
  /\ outside = 0
  /\ disk = TRUE
  /\ a = NewLease
  /\ b = NewLease
  /\ other = NewLease
  /\ starts = 0
  /\ badStart = FALSE
  /\ waiting = FALSE
  /\ letter = "none"
  /\ wakes = 0
  /\ ack = FALSE

Request ==
  /\ a.phase \in {"none", "done"}
  /\ a.gen < MaxGen
  /\ a' = Queued(a)
  /\ UNCHANGED <<now, tier, outside, disk, b, other, starts, badStart, waiting, letter, wakes, ack>>

RequestOther ==
  /\ other.phase \in {"none", "done"}
  /\ other.gen < MaxGen
  /\ other' = Queued(other)
  /\ UNCHANGED <<now, tier, outside, disk, a, b, starts, badStart, waiting, letter, wakes, ack>>

GrantA ==
  /\ a.phase = "queued"
  /\ CanReserve
  /\ ~Held(b)
  /\ a' = Grant(a, now)
  /\ UNCHANGED <<now, tier, outside, disk, b, other, starts, badStart, waiting, letter, wakes, ack>>

GrantOther ==
  /\ other.phase = "queued"
  /\ CanReserve
  /\ other' = Grant(other, now)
  /\ UNCHANGED <<now, tier, outside, disk, a, b, starts, badStart, waiting, letter, wakes, ack>>

BStep ==
  /\ IF Held(b) THEN
       b' = Retired(b)
     ELSE
       /\ ~Held(a)
       /\ CanReserve
       /\ b' = Begin(b)
  /\ UNCHANGED <<now, tier, outside, disk, a, other, starts, badStart, waiting, letter, wakes, ack>>

StartA(gen) ==
  /\ a.phase = "reserved"
  /\ gen \in {a.gen, a.gen + 1}
  /\ gen = a.gen
  /\ now < a.until
  /\ CanStart
  /\ a' = Begin(a)
  /\ starts' = starts + 1
  /\ UNCHANGED <<now, tier, outside, disk, b, other, badStart, waiting, letter, wakes, ack>>

StartOther ==
  /\ other.phase = "reserved"
  /\ now < other.until
  /\ CanStart
  /\ other' = Begin(other)
  /\ UNCHANGED <<now, tier, outside, disk, a, b, starts, badStart, waiting, letter, wakes, ack>>

Finish(gen) ==
  /\ a.phase = "running"
  /\ gen \in {a.gen, a.gen + 1}
  /\ gen = a.gen
  /\ a' = Retired(a)
  /\ letter' = "owed"
  /\ UNCHANGED <<now, tier, outside, disk, b, other, starts, badStart, waiting, wakes, ack>>

Expire ==
  \/ /\ a.phase = "running"
     /\ now >= a.until
     /\ a' = [a EXCEPT !.phase = "draining"]
     /\ UNCHANGED <<now, tier, outside, disk, b, other, starts, badStart, waiting, letter, wakes, ack>>
  \/ /\ a.phase = "reserved"
     /\ now >= a.until
     /\ a' = Retired(a)
     /\ letter' = "owed"
     /\ UNCHANGED <<now, tier, outside, disk, b, other, starts, badStart, waiting, wakes, ack>>
  \/ /\ Held(other)
     /\ now >= other.until
     /\ ~other.live
     /\ other' = Retired(other)
     /\ UNCHANGED <<now, tier, outside, disk, a, b, starts, badStart, waiting, letter, wakes, ack>>

ProveExited ==
  /\ a.phase = "draining"
  /\ a' = [a EXCEPT !.live = FALSE]
  /\ UNCHANGED <<now, tier, outside, disk, b, other, starts, badStart, waiting, letter, wakes, ack>>

Reap ==
  /\ a.phase = "draining"
  /\ ~a.live
  /\ a' = Retired(a)
  /\ letter' = "owed"
  /\ UNCHANGED <<now, tier, outside, disk, b, other, starts, badStart, waiting, wakes, ack>>

FinishOther ==
  /\ other.phase = "running"
  /\ other' = Retired(other)
  /\ UNCHANGED <<now, tier, outside, disk, a, b, starts, badStart, waiting, letter, wakes, ack>>

Pressure(demand) ==
  /\ outside' = demand
  /\ UNCHANGED <<now, tier, disk, a, b, other, starts, badStart, waiting, letter, wakes, ack>>

DiskFlip ==
  /\ disk' = ~disk
  /\ UNCHANGED <<now, tier, outside, a, b, other, starts, badStart, waiting, letter, wakes, ack>>

Tick ==
  /\ now < MaxNow
  /\ now' = now + 1
  /\ UNCHANGED <<tier, outside, disk, a, b, other, starts, badStart, waiting, letter, wakes, ack>>

Park ==
  /\ letter = "none"
  /\ ~waiting
  /\ waiting' = TRUE
  /\ UNCHANGED <<now, tier, outside, disk, a, b, other, starts, badStart, letter, wakes, ack>>

Deliver ==
  /\ letter = "owed"
  /\ wakes = 0
  /\ letter' = "delivered"
  /\ wakes' = 1
  /\ waiting' = FALSE
  /\ UNCHANGED <<now, tier, outside, disk, a, b, other, starts, badStart, ack>>

Ack ==
  /\ letter = "delivered"
  /\ ~ack
  /\ ack' = TRUE
  /\ UNCHANGED <<now, tier, outside, disk, a, b, other, starts, badStart, waiting, letter, wakes>>

\* Mutant transitions (enabled only when CheckGuards = FALSE).
MutantDuplicate ==
  /\ ~CheckGuards
  /\ letter = "delivered"
  /\ ~ack
  /\ wakes < 2
  /\ wakes' = wakes + 1
  /\ UNCHANGED <<now, tier, outside, disk, a, b, other, starts, badStart, waiting, letter, ack>>

MutantStaleSnapshot ==
  /\ ~CheckGuards
  /\ letter = "delivered"
  /\ waiting' = TRUE
  /\ UNCHANGED <<now, tier, outside, disk, a, b, other, starts, badStart, letter, wakes, ack>>

MutantBelowFloor ==
  /\ ~CheckGuards
  /\ a.phase = "reserved"
  /\ ~disk
  /\ a' = Begin(a)
  /\ badStart' = TRUE
  /\ UNCHANGED <<now, tier, outside, disk, b, other, starts, waiting, letter, wakes, ack>>

MutantExpiredLive ==
  /\ ~CheckGuards
  /\ a.phase = "draining"
  /\ a.live
  /\ a' = [a EXCEPT !.phase = "done"]
  /\ UNCHANGED <<now, tier, outside, disk, b, other, starts, badStart, waiting, letter, wakes, ack>>

MutantIgnoredKey ==
  /\ ~CheckGuards
  /\ Held(a)
  /\ ~Held(b)
  /\ CanReserve
  /\ b' = Begin(b)
  /\ UNCHANGED <<now, tier, outside, disk, a, other, starts, badStart, waiting, letter, wakes, ack>>

Next ==
  \/ Request
  \/ RequestOther
  \/ GrantA
  \/ GrantOther
  \/ BStep
  \/ \E gen \in 0..(MaxGen + 1) : StartA(gen) \/ Finish(gen)
  \/ StartOther
  \/ Expire
  \/ ProveExited
  \/ Reap
  \/ FinishOther
  \/ \E demand \in {0, 1, 2} : Pressure(demand)
  \/ DiskFlip
  \/ Tick
  \/ Park
  \/ Deliver
  \/ Ack
  \/ MutantDuplicate
  \/ MutantStaleSnapshot
  \/ MutantBelowFloor
  \/ MutantExpiredLive
  \/ MutantIgnoredKey

Spec == Init /\ [][Next]_vars

ProtectedCoreFloor == Used + 2 <= tier
WakeAtMostOnce == wakes <= 1
NoBadStart == ~badStart
DeviceMutualExclusion == ~(Held(a) /\ Held(b))
LiveImpliesHeld == a.live => Held(a)
DeliveredClearsWaiting == letter = "delivered" => ~waiting
AckedWasWokenOnce == ack => wakes = 1

Safe ==
  /\ ProtectedCoreFloor
  /\ WakeAtMostOnce
  /\ NoBadStart
  /\ DeviceMutualExclusion
  /\ LiveImpliesHeld
  /\ DeliveredClearsWaiting
  /\ AckedWasWokenOnce
================================================================================
