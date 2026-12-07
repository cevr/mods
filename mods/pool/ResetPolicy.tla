------------------------------ MODULE ResetPolicy ------------------------------
(*
 * Automatic reset redemption policy across full, Fable and Codex credits
 * (mods/pool/claim-rule.ts, mods/pool/resets.ts, mods/pool/pace.ts).
 *
 * Snapshots represent observed provider readings, not forecast demand. Covers
 * exhaustion vs forecast, Fable own-usage subtraction, Codex 7-day cadence
 * restart, 30-minute natural-reset boundary, 24-hour / 6-hour expiry, room veto
 * when another usable login has room, and refill beside a refused or stale peer.
 *
 * Check: bun scripts/spec.ts mods/pool/ResetPolicy.tla
 * Conformance & all 6 mutants: bun scripts/verify-pool-pace.ts
 *
 * @reads mods/pool/claim-rule.ts mods/pool/resets.ts mods/pool/pace.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  SeedLefts,
  SeedExpires,
  MaxSteps,
  Early,
  WrongFable,
  FreeCodex,
  PeriodCap,
  RoomOnReading,
  RoomBlind

VARIABLES
  r,
  claim,
  afterWeek,
  afterFable,
  afterLeft,
  sampled,
  steps

vars == <<r, claim, afterWeek, afterFable, afterLeft, sampled, steps>>

Kinds == {"full", "fable", "codex"}
Others == {"none", "room", "signin", "stale"}

Depleted(rd) ==
  IF rd.kind = "fable"
  THEN rd.fable = 100 \/ (rd.week >= 99 /\ rd.fableShared > 0)
  ELSE rd.week >= 99

Restore(rd) ==
  IF rd.kind = "fable"
  THEN (IF rd.fable > rd.fableShared THEN rd.fable ELSE rd.fableShared)
  ELSE rd.week

Expiring(rd) ==
  /\ rd.expires <= 1440
  /\ (Depleted(rd) \/ rd.expires <= 360)
  /\ Restore(rd) > 0

Working(rd) == rd.running \/ rd.held
WaitsWith(rd, room) == rd.held \/ (rd.running /\ ~room)

ValuableWith(rd, room) ==
  /\ rd.credits > 0
  /\ ~rd.pending
  /\ rd.weekLeft > 30
  /\ (Expiring(rd) \/ (WaitsWith(rd, room) /\ Depleted(rd) /\ Restore(rd) > 0 /\ (rd.kind # "fable" \/ rd.week - rd.fableShared < 99)))

Valuable(rd) == ValuableWith(rd, rd.other = "room")

RoomSeen(rd) ==
  IF RoomBlind THEN FALSE
  ELSE IF RoomOnReading THEN rd.other # "none"
  ELSE rd.other = "room"

Decide(rd) ==
  /\ (ValuableWith(rd, RoomSeen(rd)) \/ (Early /\ Working(rd) /\ rd.week >= 85 /\ rd.credits > 0 /\ ~rd.pending))
  /\ (~PeriodCap \/ rd.spent = 0)

AfterWeekOf(rd, cl) ==
  IF ~cl THEN rd.week
  ELSE IF rd.kind = "fable" THEN (IF WrongFable THEN 0 ELSE rd.week - rd.fableShared)
  ELSE 0

AfterFableOf(rd, cl) ==
  IF cl /\ rd.kind \in {"fable", "codex"} THEN 0 ELSE rd.fable

AfterLeftOf(rd, cl) ==
  IF cl /\ rd.kind = "codex" /\ ~FreeCodex THEN 10080 ELSE rd.weekLeft

AssignReading(rd, nextSteps) ==
  LET cl == Decide(rd)
  IN /\ r' = rd
     /\ claim' = cl
     /\ afterWeek' = AfterWeekOf(rd, cl)
     /\ afterFable' = AfterFableOf(rd, cl)
     /\ afterLeft' = AfterLeftOf(rd, cl)
     /\ sampled' = TRUE
     /\ steps' = nextSteps

BaseReading == [
  kind |-> "full",
  week |-> 0,
  fable |-> 0,
  fableShared |-> 0,
  weekLeft |-> 720,
  expires |-> 50000,
  credits |-> 0,
  running |-> FALSE,
  held |-> FALSE,
  other |-> "none",
  pending |-> FALSE,
  spent |-> 0
]

FablesFor(k) == IF k = "fable" THEN {0, 60, 100} ELSE IF k = "codex" THEN {0, 100} ELSE {0}
PartsFor(k) == IF k = "fable" THEN {0, 30, 60} ELSE {0}

TypeOK ==
  /\ r.kind \in Kinds
  /\ r.week \in 0..100
  /\ r.fable \in 0..100
  /\ r.fableShared \in 0..100
  /\ r.weekLeft \in 0..10080
  /\ r.expires \in 1..50000
  /\ r.credits \in 0..2
  /\ r.running \in BOOLEAN
  /\ r.held \in BOOLEAN
  /\ r.other \in Others
  /\ r.pending \in BOOLEAN
  /\ r.spent \in 0..3
  /\ claim \in BOOLEAN
  /\ afterWeek \in 0..100
  /\ afterFable \in 0..100
  /\ afterLeft \in 0..10080
  /\ sampled \in BOOLEAN
  /\ steps \in 0..MaxSteps

Init ==
  /\ r = BaseReading
  /\ claim = FALSE
  /\ afterWeek = 0
  /\ afterFable = 0
  /\ afterLeft = 720
  /\ sampled = FALSE
  /\ steps = 0

Sample ==
  /\ ~sampled
  /\ \E k \in Kinds, w \in {85, 99, 100}, lf \in SeedLefts,
        ex \in SeedExpires, cr \in {0, 2}, rn \in BOOLEAN,
        hl \in BOOLEAN, ot \in Others, pn \in BOOLEAN, sp \in {0, 1} :
       \E fb \in FablesFor(k), pt \in PartsFor(k) :
         /\ pt <= w
         /\ AssignReading([
              kind |-> k,
              week |-> w,
              fable |-> fb,
              fableShared |-> pt,
              weekLeft |-> lf,
              expires |-> ex,
              credits |-> cr,
              running |-> rn,
              held |-> hl,
              other |-> ot,
              pending |-> pn,
              spent |-> sp
            ], 0)

Tick ==
  /\ sampled
  /\ steps < MaxSteps
  /\ r.weekLeft > 0
  /\ r.expires > 1
  /\ AssignReading([r EXCEPT !.weekLeft = r.weekLeft - 1, !.expires = r.expires - 1], steps + 1)

Redeem ==
  /\ sampled
  /\ steps < MaxSteps
  /\ claim
  /\ AssignReading([r EXCEPT !.week = afterWeek, !.fable = afterFable, !.fableShared = 0,
                             !.weekLeft = afterLeft, !.credits = r.credits - 1, !.spent = r.spent + 1], steps + 1)

Consume ==
  /\ sampled
  /\ steps < MaxSteps
  /\ r.credits > 0
  /\ ~r.pending
  /\ AssignReading([r EXCEPT !.week = 100, !.fable = 100, !.fableShared = IF r.kind = "fable" THEN 50 ELSE 0], steps + 1)

Next ==
  \/ Sample
  \/ Tick
  \/ Redeem
  \/ Consume

Spec == Init /\ [][Next]_vars

NoForecastClaim == claim => Valuable(r)
NoMissedReset == Valuable(r) => claim
FableSubtractsOwn ==
  (claim /\ r.kind = "fable") =>
    (afterWeek = r.week - r.fableShared /\ afterFable = 0 /\ afterLeft = r.weekLeft)
Cadence == (claim /\ r.kind = "codex") => afterLeft = 10080

Safe == NoForecastClaim /\ NoMissedReset /\ FableSubtractsOwn /\ Cadence
================================================================================
