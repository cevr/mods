import { describe, expect } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { stepLogLaws } from "../laws.ts"
import { sessionReport, sessionsWhere } from "../ledger-store.ts"
import * as MemoryLedgerStore from "../memory/ledger-store.ts"
import { LedgerStore } from "../service.ts"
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
