// The session's one letter timer (registry.ts `waitAndClaim`) loses no settle, whenever it lands: while the timer claims,
// while it reads what is due next, and as it ends. The store answers its reads late, so each of those is a moment the
// other call's settle can land in; a missed one would leave its result untold with the session idle.
import { describe, expect } from "bun:test"
import { Context, Effect, Exit, Fiber, Layer, Option, Scope } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { WINDOW_MS } from "../handle.ts"
import { layer, Registry } from "../registry.ts"
import { WakeStore } from "../service.ts"
import * as MemoryCourier from "./courier.ts"
import * as MemoryStore from "./store.ts"

/** The memory store, one read of the handles in four answered 30 ms after it took them, the others at once, by the seed. */
const lateStore = (seed: number, armed: { late: boolean }) => {
  let state = seed
  const late = Effect.suspend(() => {
    if (!armed.late) return Effect.void
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return Effect.sleep(30 * Number(Math.floor(state / 65_536) % 4 === 0))
  })
  return Layer.effect(
    WakeStore,
    Effect.map(WakeStore, (store) => WakeStore.of({ ...store, handles: Effect.tap(store.handles, () => late) })),
  ).pipe(Layer.provide(MemoryStore.layer(MemoryStore.empty())))
}

/** Two calls of an idle session, the second settled `after` ms past the first: the ids told, a second past the second's window. */
const toldOf = (after: number, seed: number) =>
  Effect.gen(function* () {
    const sessions = MemoryCourier.empty("ses_a")
    const armed = { late: false }
    const scope = yield* Scope.make()
    const services = yield* Layer.buildWithScope(
      layer({ server: "srv_1", location: "/work/app", live: () => Effect.succeed(true), busy: () => Effect.succeed(false) }).pipe(
        Layer.provide(Layer.merge(lateStore(seed, armed), MemoryCourier.layer(sessions))),
      ),
      scope,
    )
    const registry = Context.get(services, Registry)
    const settle = (id: string) => registry.settle({ id, outcome: "succeeded", value: Option.none(), to: Option.none() })
    for (const id of ["h_first", "h_second"]) yield* registry.open({ id, sessionID: "ses_a", kind: "call", tool: Option.some("webfetch") })
    yield* settle("h_first")
    yield* Effect.forkChild(Effect.delay(settle("h_second"), after), { startImmediately: true })
    armed.late = true
    // Two milliseconds at a time around the timer's firing, so each late read is a moment of its own.
    yield* TestClock.adjust(WINDOW_MS - 40)
    for (let passed = 0; passed < 150; passed++) yield* TestClock.adjust(2)
    yield* TestClock.adjust(5_000)
    // The close reads the store too, whose answer waits on the clock.
    const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
    yield* TestClock.adjust(1_000)
    yield* Fiber.join(closing)
    const text = (sessions.inboxes.get("ses_a") ?? []).map((message) => message.letter.text).join("\n")
    return ["h_first", "h_second"].map((id) => text.split(id).length > 1)
  })

describe("the session's letter timer", () => {
  it.effect("a call settled at any moment around the timer's firing and its end is told within its window", () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 40; seed++)
        for (let after = WINDOW_MS - 30; after <= WINDOW_MS + 60; after += 3) expect({ seed, after, told: yield* toldOf(after, seed) }).toEqual({ seed, after, told: [true, true] })
    }),
    30_000,
  )
})
