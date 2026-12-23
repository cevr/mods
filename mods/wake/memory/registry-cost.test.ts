// What the registry looks at (registry.ts over handle.ts) on a host with a long history. A handle is kept until its session
// is deleted, so nearly every one is settled and told; the live ones are few. A start walks the stored handles once, and
// then neither the start's own pass nor one call's end looks at a handle at rest, whatever the history's length.
// Counted on the handles themselves: each read of a handle's phase (what `settledPhase` reads), turn (`batchOf`) and
// session is a look, so the law holds of every function that asks, not of the ones there are today.
import { describe, expect } from "bun:test"
import { Context, Effect, Layer, Option } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import * as Handles from "../handle.ts"
import { Registry, layer } from "../registry.ts"
import * as MemoryCourier from "./courier.ts"
import * as MemoryStore from "./store.ts"

const SIZES = [200, 2_000, 8_000, 20_000]
const LIVE = 200
const ROOT = "ses_root"

const looks = { phase: 0, turn: 0, session: 0 }
const counted = (handle: Handles.Handle): Handles.Handle => {
  const { phase, turn, session } = handle
  return Object.defineProperties({ ...handle }, {
    phase: { enumerable: true, get: () => (looks.phase++, phase) },
    session: { enumerable: true, get: () => (looks.session++, session) },
    ...Option.match(Option.fromUndefinedOr(turn), { onNone: () => ({}), onSome: (at) => ({ turn: { enumerable: true, get: () => (looks.turn++, at) } }) }),
  })
}
/** The looks since the last take. */
const take = () => {
  const taken = { ...looks }
  Object.assign(looks, { phase: 0, turn: 0, session: 0 })
  return taken
}

const base = (id: string, session: string, turn: number) => ({ version: 1 as const, id, session, kind: "call" as const, tool: "tools.shell", owner: "srv_live/elsewhere/1", turn, ended: 1 })

/**
 * `settled` told calls, as a long-lived host has them: a third of them the root's own (some of its live batch too), the
 * others a few to a child session; and `LIVE` open calls, half the root's one batch, half a child's each.
 */
const history = (settled: number): ReadonlyArray<Handles.Handle> => [
  ...Array.from({ length: settled }, (_, i) =>
    counted({
      ...base(`h_told_${i}`, [ROOT, `ses_${i % Math.ceil(settled / 3)}`, `ses_${i % 60}`][i % 3] ?? ROOT, [1, i][i % 2] ?? 1),
      phase: Handles.Phase.cases.Delivered.make({ disposition: "succeeded", at: 1, delivery: `d_${i}`, mode: "join" }),
    }),
  ),
  ...Array.from({ length: LIVE }, (_, i) => counted({ ...base(`h_live_${i}`, [ROOT, `ses_${i % 60}`][i % 2] ?? ROOT, 1), phase: Handles.Phase.cases.Open.make({}) })),
]

/** One instance's start over `settled` told calls, then one of the root's live calls settled: what each looked at. */
const run = (settled: number) =>
  Effect.gen(function* () {
    const handles = history(settled)
    const store = { ...MemoryStore.empty(), handles: new Map(handles.map((handle) => [handle.id, handle])) }
    const services = yield* Layer.build(
      layer({ server: "srv_1", location: "/work/app", live: () => Effect.succeed(true), busy: () => Effect.succeed(false) }).pipe(
        Layer.provide(Layer.merge(MemoryStore.layer(store), MemoryCourier.layer(MemoryCourier.empty(ROOT)))),
      ),
    )
    const registry = Context.get(services, Registry)
    take()
    yield* registry.start
    const start = take()
    yield* registry.settle({ id: "h_live_0", outcome: "succeeded", value: Option.none(), to: Option.none() })
    yield* TestClock.adjust(1)
    const settle = take()
    const state = Handles.stateOf(handles)
    take()
    const pending = Handles.pendingSessions(state)
    return { start, settle, pass: take(), pending: pending.length }
  }).pipe(Effect.scoped)

describe("the registry's cost over a long history", () => {
  it.effect("a start's pass and one call's end look at the same handles, as many times, at 200 settled as at 20,000; a start walks the rest once", () =>
    Effect.gen(function* () {
      const [small, ...larger] = yield* Effect.forEach(SIZES, run)
      if (!small) return expect.unreachable("no size was run")
      expect(small.pending).toBeGreaterThan(1)
      for (const [i, large] of larger.entries()) {
        const more = Number(SIZES[i + 1]) - Number(SIZES[0])
        expect(large.pass).toEqual(small.pass)
        expect(large.settle).toEqual(small.settle)
        // The one walk a start makes: a few looks at each handle at rest.
        for (const kind of ["phase", "turn", "session"] as const) expect((large.start[kind] - small.start[kind]) / more).toBeLessThanOrEqual(10)
      }
    }),
    120_000,
  )
})
