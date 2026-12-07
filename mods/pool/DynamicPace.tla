------------------------------ MODULE DynamicPace ------------------------------
(*
 * Account-local weekly pacing and launch-charge admission
 * (mods/pool/pace.ts, mods/pool/weekly-pace.ts).
 *
 * One quota unit is 1/16800 of a week; time is hours. 99% / 168h is 99
 * units/hour, with 840 units (5 percentage points) of launch leeway. Two
 * accounts expose cross-account interference across snapshot sampling, tick,
 * reading observation, observed rollover reset, start charging and settlement.
 *
 * Check: bun scripts/spec.ts mods/pool/DynamicPace.tla
 * Conformance & all 4 mutants: bun scripts/verify-pool-pace.ts
 *
 * @reads mods/pool/pace.ts mods/pool/weekly-pace.ts mods/pool/status.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  MaxSteps,
  PooledDebt,
  AllOpen,
  FreeStarts,
  IgnoreLimits

VARIABLES
  a,
  b,
  charged,
  eligible,
  sampled,
  steps

vars == <<a, b, charged, eligible, sampled, steps>>

Ids == {0, 1}
Target == 16632
Week == 168
Leeway == 840
Extras == {0, 50, 99, 100, 149, 198}
Deadlines == {0, 24, 84, 160}

Line(acc) ==
  LET elapsed == Week - acc.left
      extraPace ==
        IF acc.extra = 50 THEN elapsed * 50
        ELSE IF acc.extra = 99 THEN elapsed * 99
        ELSE IF acc.extra = 100 THEN elapsed * 100
        ELSE IF acc.extra = 149 THEN elapsed * 149
        ELSE IF acc.extra = 198 THEN elapsed * 198
        ELSE 0
      paced == elapsed * 99 + extraPace + Leeway
      progress ==
        IF acc.deadline = 24 THEN (Target * elapsed) \div 24
        ELSE IF acc.deadline = 84 THEN (Target * elapsed) \div 84
        ELSE (Target * elapsed) \div 160
      urgent ==
        IF acc.deadline = 0 THEN 0
        ELSE IF elapsed >= acc.deadline THEN Target + Leeway
        ELSE progress + Leeway
  IN IF paced > urgent THEN paced ELSE urgent

Open(acc) ==
  /\ acc.fresh
  /\ ~acc.held
  /\ acc.shortOpen
  /\ acc.modelOpen
  /\ acc.left > 0
  /\ acc.used < Target

Ready(acc) == Open(acc) /\ acc.used <= Line(acc)
Room(acc) == IF Ready(acc) THEN Line(acc) - acc.used ELSE 0
At(accA, accB, id) == IF id = 0 THEN accA ELSE accB

Offered(accA, accB) ==
  {id \in Ids :
    LET acc == At(accA, accB, id)
    IN IF IgnoreLimits THEN acc.used <= Line(acc)
       ELSE IF AllOpen THEN Open(acc)
       ELSE Ready(acc)}

Decision(accA, accB, ch) ==
  LET choices == Offered(accA, accB)
      fits ==
        IF PooledDebt THEN
          (IF accA.fresh /\ accA.left > 0 THEN accA.used ELSE 0)
          + (IF accB.fresh /\ accB.left > 0 THEN accB.used ELSE 0)
          + ch
          <= (IF accA.fresh /\ accA.left > 0 THEN Line(accA) ELSE 0)
             + (IF accB.fresh /\ accB.left > 0 THEN Line(accB) ELSE 0)
        ELSE Room(accA) + Room(accB) >= (IF FreeStarts THEN 0 ELSE ch)
  IN IF choices # {} /\ fits THEN choices ELSE {}

Single(acc, ch) == Ready(acc) /\ Room(acc) >= ch

Valid(acc) ==
  /\ acc.used >= 0 /\ acc.used <= 16800
  /\ acc.left >= 0 /\ acc.left <= Week
  /\ acc.fresh \in BOOLEAN
  /\ acc.held \in BOOLEAN
  /\ acc.shortOpen \in BOOLEAN
  /\ acc.modelOpen \in BOOLEAN
  /\ acc.extra \in Extras
  /\ acc.deadline \in Deadlines

Advance(acc) == [acc EXCEPT !.left = IF acc.left > 0 THEN acc.left - 1 ELSE 0]

Healthy == [
  used |-> 0,
  left |-> 168,
  fresh |-> TRUE,
  held |-> FALSE,
  shortOpen |-> TRUE,
  modelOpen |-> TRUE,
  extra |-> 0,
  deadline |-> 0
]

SeedAccounts == {
  Healthy,
  [Healthy EXCEPT !.used = 15792, !.left = 72],
  [Healthy EXCEPT !.used = 9072, !.left = 84],
  [Healthy EXCEPT !.used = 16631, !.left = 1],
  [Healthy EXCEPT !.used = 16632, !.left = 84],
  [Healthy EXCEPT !.used = 15000, !.left = 8],
  [Healthy EXCEPT !.used = 500, !.left = 0],
  [Healthy EXCEPT !.held = TRUE],
  [Healthy EXCEPT !.fresh = FALSE],
  [Healthy EXCEPT !.shortOpen = FALSE],
  [Healthy EXCEPT !.modelOpen = FALSE],
  [Healthy EXCEPT !.used = 10000, !.left = 84, !.extra = 99, !.deadline = 0],
  [Healthy EXCEPT !.used = 15000, !.left = 150, !.extra = 198, !.deadline = 24],
  [Healthy EXCEPT !.used = 9000, !.left = 126, !.extra = 100, !.deadline = 84],
  [Healthy EXCEPT !.used = 4000, !.left = 120, !.extra = 50, !.deadline = 160]
}

SeedCharges == {0, 84, 168, 1680}

AssignSnapshot(nextA, nextB, nextCh, nextSteps) ==
  /\ a' = nextA
  /\ b' = nextB
  /\ charged' = nextCh
  /\ eligible' = Decision(nextA, nextB, nextCh)
  /\ sampled' = TRUE
  /\ steps' = nextSteps

TypeOK ==
  /\ Valid(a)
  /\ Valid(b)
  /\ charged >= 0 /\ charged <= 1764
  /\ eligible \subseteq Ids
  /\ sampled \in BOOLEAN
  /\ steps \in 0..MaxSteps

Init ==
  /\ a = Healthy
  /\ b = Healthy
  /\ charged = 0
  /\ eligible = Decision(Healthy, Healthy, 0)
  /\ sampled = FALSE
  /\ steps = 0

Sample ==
  /\ ~sampled
  /\ \E accA \in SeedAccounts, accB \in SeedAccounts, ch \in SeedCharges :
       AssignSnapshot(accA, accB, ch, 0)

Tick ==
  /\ sampled
  /\ steps < MaxSteps
  /\ AssignSnapshot(Advance(a), Advance(b), charged, steps + 1)

Observe(id, upd) ==
  /\ sampled
  /\ steps < MaxSteps
  /\ IF id = 0
     THEN AssignSnapshot(upd, b, charged, steps + 1)
     ELSE AssignSnapshot(a, upd, charged, steps + 1)

Reset(id) ==
  /\ sampled
  /\ steps < MaxSteps
  /\ LET old == At(a, b, id)
         upd == [old EXCEPT !.used = 0, !.left = 168, !.fresh = TRUE, !.held = FALSE]
     IN /\ old.left = 0
        /\ IF id = 0
           THEN AssignSnapshot(upd, b, charged, steps + 1)
           ELSE AssignSnapshot(a, upd, charged, steps + 1)

Start ==
  /\ sampled
  /\ steps < MaxSteps
  /\ eligible # {}
  /\ charged < 1680
  /\ AssignSnapshot(a, b, charged + 84, steps + 1)

Settle ==
  /\ sampled
  /\ steps < MaxSteps
  /\ charged >= 84
  /\ AssignSnapshot(a, b, charged - 84, steps + 1)

Next ==
  \/ Sample
  \/ Tick
  \/ \E id \in Ids, upd \in SeedAccounts : Observe(id, upd)
  \/ \E id \in Ids : Reset(id)
  \/ Start
  \/ Settle

Spec == Init /\ [][Next]_vars

NoForeignDebt == \A id \in Ids : Single(At(a, b, id), charged) => id \in eligible
OwnCycle == \A id \in eligible : Ready(At(a, b, id))
FleetCharged == eligible = {} \/ Room(a) + Room(b) >= charged
OneAvailable ==
  IF Open(a) /\ ~Open(b) THEN (0 \in eligible) <=> Single(a, charged)
  ELSE IF Open(b) /\ ~Open(a) THEN (1 \in eligible) <=> Single(b, charged)
  ELSE TRUE
FinishCycle ==
  \A id \in Ids :
    LET acc == At(a, b, id)
    IN (Open(acc) /\ acc.left <= 8 /\ charged = 0) => id \in eligible

Safe == TypeOK /\ NoForeignDebt /\ OwnCycle /\ FleetCharged /\ OneAvailable /\ FinishCycle
================================================================================
