import { describe, expect } from "bun:test"
import { Effect, Layer, Option, Result } from "effect"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { stepLogLaws } from "../laws.ts"
import { sessionReport, sessionsWhere } from "../ledger-store.ts"
import * as MemoryLedgerStore from "../memory/ledger-store.ts"
import { LedgerStore, LedgerUnavailable, StepLog } from "../service.ts"
import { callsOf } from "./step-log.ts"
import * as LedgerStepLog from "./step-log.ts"

const at = (minute: number) => `2026-11-04T15:${String(minute).padStart(2, "0")}:00.000Z`

/** Each session's steps as children reported to the ledger, one a minute in order. */
const seeded = (world: Readonly<Record<string, ReadonlyArray<string>>>) =>
  Layer.effectDiscard(
    Effect.flatMap(LedgerStore, (store) =>
      store.write(
        Object.entries(world).flatMap(([session, units], s) =>
          units.map((unit, i) => sessionReport(`${session}-${i}`, 1, "call", { parent: session, agent: "implementor", role: "implementor", unit, round: 1, started: at(s * 10 + i) })),
        ),
      ),
    ),
  )

stepLogLaws("ledger StepLog", (world) => LedgerStepLog.layer.pipe(Layer.provideMerge(seeded(world)), Layer.provide(MemoryLedgerStore.layer)))

describe("a root's calls, as the ledger's rows of its children give them", () => {
  effectTest(
    "newest called first; each unit at its newest step; the step's description from its role, unit and round",
    Effect.gen(function* () {
        const store = yield* LedgerStore
        yield* store.write([
          sessionReport("one", 1, "call", { parent: "root", agent: "implementor", role: "implementor", unit: "auth", round: 1, started: at(1) }),
          sessionReport("two", 1, "call", { parent: "root", agent: "worker", started: at(2) }),
          sessionReport("one", 2, "call", { started: at(3) }),
        ])
        const calls = callsOf(yield* store.sessions(sessionsWhere({ parent: "root" })))
        expect(calls.children.map((child) => [child.child, child.agent, child.description, child.calledAt - child.startedAt])).toEqual([
          ["one", "implementor", Option.some("implementor auth r1"), 120_000],
          ["two", "worker", Option.none(), 0],
        ])
        expect([...calls.units]).toEqual([["auth", Date.parse(at(3))]])
      }).pipe(Effect.provide(MemoryLedgerStore.layer), Effect.orDie),
    hangGuard("in-memory"),
  )
})

/** The in-memory ledger whose every session read fails with `unavailable`. */
const refusing = (unavailable: LedgerUnavailable) =>
  Layer.effect(LedgerStore, Effect.map(Effect.service(LedgerStore), (store) => LedgerStore.of({ ...store, sessions: () => Effect.fail(unavailable) }))).pipe(Layer.provide(MemoryLedgerStore.layer))

describe("a ledger that does not answer", () => {
  effectTest(
    "fails every step read (never \"no steps\"); one that answers the checkout is in no project reads as none",
    Effect.gen(function* () {
      const reads = (unavailable: LedgerUnavailable) =>
        Effect.gen(function* () {
          const log = yield* StepLog
          return yield* Effect.all([log.units("root"), log.sessions, Effect.map(log.calls("root"), (calls) => calls.children)]).pipe(Effect.result)
        }).pipe(Effect.provide(LedgerStepLog.layer.pipe(Layer.provide(refusing(unavailable)))))
      const down = new LedgerUnavailable({ reason: "the ledger's process ended" })
      expect(yield* reads(down)).toEqual(Result.fail(down))
      expect(yield* reads(new LedgerUnavailable({ reason: "it has no origin remote", noProject: true }))).toEqual(Result.succeed([[], [], []]))
    }),
    hangGuard("in-memory"),
  )
})
