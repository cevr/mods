---
name: verify-pool-pace
description: Verify account-local weekly admission and reset policy with everystate TLA+ specs and replay reachable snapshots against TypeScript. Use when changing weekly pace, eligibility, fleet start charging, reset rebasing, or request placement in the account pool.
---

# Verify pool pace

Run from `opencode/`:

```sh
bun scripts/verify-pool-pace.ts
```

The command runs the pinned `everystate` TLA+ model checker (`bun scripts/spec.ts mods/pool/DynamicPace.tla mods/pool/ResetPolicy.tla` also checks the gate configurations), checks ordinary admission across boundary accounts, extra stock, urgency deadlines, rollover and launch charges, checks automatic reset decisions across full, Fable and Codex credits, requires counterexamples from all ten broken policies (four admission mutants and six reset mutants), and replays every reachable TLA+ snapshot against the real `dispatchPace`, `plannedShare`, `decideClaim`, `hasRoom` and Fable `effectOf`. It keeps logs and snapshot JSON in `out/pool-pace/`.

## Scope and boundaries

- `mods/pool/DynamicPace.tla` models two accounts over working-time units (`1/168` of the week's working-time plan per tick, `1/16800` of a week per quota unit), scheduled capacity stock and deadline urgency, observed rollover resets, and fleet start charges (`NoForeignDebt`, `OwnCycle`, `FleetCharged`, `OneAvailable`, `FinishCycle`).
- `mods/pool/ResetPolicy.tla` models proposed automatic reset decisions over full, Fable and Codex credits, exhaustion vs forecast, Fable own-usage subtraction, Codex 7-day cadence restart, the 30-minute natural-reset boundary, 24-hour expiry and 6-hour last call, and room vetoes vs refused or stale peer logins (`NoForecastClaim`, `NoMissedReset`, `FableSubtractsOwn`, `Cadence`).
- Root primary messages and compaction intentionally bypass soft pacing; `mods/pool/launch-admission.md` and the world tests cover this exception, its evidence requirements and hard limits.
- `scripts/verify-pool-pace.ts` maps the model's working-time progress to wall-clock `resetAt` / `expiresAt` through `plannedShare` (`mods/pool/working-time.ts`) and checks every reachable snapshot against TypeScript. Reset snapshots compare the pure claim rule, `hasRoom`, and Fable `effectOf`; production candidate ranking, freshness filtering, leases, transport, persisted generation keys and refund reservations are covered by `mods/pool/admission.test.ts`, `mods/pool/reset-use.test.ts`, `mods/pool/reset-safety.test.ts`, and the pool's simulated journeys.

## Read a failure

- The four admission mutants check `PooledDebt` (`NoForeignDebt`), `AllOpen` (`OwnCycle`), `FreeStarts` (`FleetCharged`), and `IgnoreLimits` (`OwnCycle`).
- The six reset mutants check `Early` (`NoForecastClaim`), `WrongFable` (`FableSubtractsOwn`), `FreeCodex` (`Cadence`), `PeriodCap` (`NoMissedReset`), `RoomOnReading` (`NoMissedReset`), and `RoomBlind` (`NoForecastClaim`).
- If TLA+ model checking passes but replay fails, compare the supplied windows and the model's eligible set or claim decision with the returned `dispatchPace` / `decideClaim` answer before changing either rule. Preserve the owner's requested invariants.

## Prove the guard still catches a real regression

In an isolated workspace, temporarily remove the zero clamp in `weekly-pace.ts`'s `roomAt`, so an ahead-of-pace account contributes negative room. Run:

```sh
bun scripts/verify-pool-pace.ts --replay-only
```

It must fail on the saved fresh-account witness. Restore that edit and rerun: it must pass. Keep the mutation out of commits. Then run the normal repository gate and the pool drive described by `verify-opencode`.
