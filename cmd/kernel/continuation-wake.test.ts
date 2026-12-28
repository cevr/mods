// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports run the psychoscript worker
// A cell's continuation through the kernel plugin (the composition root, its real model and a real psychoscript
// worker), with the wakes' handle registry stood in: a cell that leaves work running answers at once, naming its
// continuation as a handle the registry holds open; no cell is held while it runs; its end settles that handle once,
// with what it wrote, which is what wakes the session (the registry's letter: cut.sim.test.ts).
import { describe, expect } from "bun:test"
import { Deferred, Effect, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import type { Json } from "@dotfiles/opencode-kernel/frame"
import { type Listed, type Registry, standInRegistry, start } from "./host.fixture.ts"
import { until } from "./held-clock.fixture.ts"

/** The stand-in registry, each settle counted by its handle. */
const countingRegistry = Effect.map(standInRegistry, (inner) => {
  const settles: Array<string> = []
  const own: { readonly settle: (ask: { readonly id: string; readonly outcome: string; readonly value?: Json }) => Effect.Effect<unknown> } = Object.assign({}, inner.client)
  const registry: Registry = {
    readings: inner.readings,
    client: Object.assign({}, inner.client, {
      settle: (ask: { readonly id: string; readonly outcome: string; readonly value?: Json }) => {
        settles.push(ask.id)
        return own.settle(ask)
      },
    }),
  }
  return { registry, settles }
})

/** The echo tool: each text it was called with, in order. */
const echoOf = (said: Array<string>): Listed => ({
  id: "echo",
  description: "Echo a text",
  input: Schema.Struct({ text: Schema.String }),
  execute: (input: { readonly text: string }) => Effect.sync(() => {
    said.push(input.text)
    return { content: `echo ${input.text}` }
  }),
})

/** The slow tool: each call counted, answering `{ slow: true }` once `release` is done. */
const slowOf = (made: Array<string>, release: Deferred.Deferred<void>): Listed => ({
  id: "slow",
  description: "A slow call",
  input: Schema.Struct({}),
  execute: () => Effect.sync(() => void made.push("slow")).pipe(Effect.andThen(Deferred.await(release)), Effect.as({ content: "slow done" })),
})
/** The gate: each call counted, answering once `opened` is done. */
const gateOf = (made: Array<string>, opened: Deferred.Deferred<void>): Listed => ({
  id: "gate",
  description: "A gate",
  input: Schema.Struct({}),
  execute: () => Effect.sync(() => void made.push("gate")).pipe(Effect.andThen(Deferred.await(opened)), Effect.as({ content: "gate open" })),
})
/** The handle a cell's answer names its continuation by. */
const contOf = (answer: string) => Option.getOrElse(Option.fromNullishOr(/cont_\w+/.exec(answer)?.[0]), () => "none")

/** A later timer's continuation (due at 600 ms) ran to its end: any timer due before it would have rung by now. */
const pastTimers = (call: (code: string) => Effect.Effect<string, unknown>, registry: Registry) =>
  Effect.gen(function* () {
    const marker = contOf(yield* call("setTimeout(() => console.log('marker'), 600); 'left'"))
    yield* until(() => registry.readings.get(marker)?.state === "settled")
    expect(registry.readings.get(marker)).toEqual({ state: "settled", disposition: "succeeded", value: "marker" })
  })

describe("a cell's continuation on psychoscript, through the plugin", () => {
  it.scopedLive("sleep, then a tool call: the turn ends at once, no cell is held, and the continuation's end settles its handle once with its output", () =>
      Effect.gen(function* () {
        const said: Array<string> = []
        const { registry, settles } = yield* countingRegistry
        const { call } = yield* start({ engine: "psychoscript" }, { registry, tools: [echoOf(said)] })
        const answer = yield* call("(async () => { while (!globalThis.awake) await new Promise((r) => setTimeout(r, 10)); const got = await tools.echo({ text: 'hi' }); console.log(got) })(); 'left running'")
        const handle = Option.getOrElse(Option.fromNullishOr(/cont_\w+/.exec(answer)?.[0]), () => "none")
        expect(answer).toContain(`continuation → ${handle}`)
        expect(registry.readings.get(handle)).toEqual({ state: "open" })
        // No cell is held: the next cell runs while the continuation sleeps, and its tool is not yet called.
        expect(yield* call("1 + 1")).toBe("2")
        expect(said).toEqual([])
        yield* call("globalThis.awake = true; 0")
        yield* until(() => registry.readings.get(handle)?.state === "settled")
        expect(registry.readings.get(handle)).toEqual({ state: "settled", disposition: "succeeded", value: "echo hi" })
        expect(said).toEqual(["hi"])
        expect(settles.filter((id) => id === handle)).toEqual([handle])
      }), 30_000)

  // The timer is held behind a gate (the `gate` call, answered only once the cancel is acknowledged), so the cancel
  // precedes its due time by construction, however loaded the host: no timed wait decides the order.
  it.scopedLive("tools.handles.cancel(cont_…) stops the continuation: its timer and its next call never run, its calls in flight run on as their own handles, and the cancel is its one end", () =>
    Effect.gen(function* () {
      const said: Array<string> = []
      const release = yield* Deferred.make<void>()
      const opened = yield* Deferred.make<void>()
      const { registry, settles } = yield* countingRegistry
      const { call } = yield* start({ engine: "psychoscript" }, { registry, tools: [echoOf(said), slowOf(said, release), gateOf(said, opened)] })
      const answer = yield* call("(async () => { await tools.slow({}); await tools.echo({ text: 'after the call' }) })(); tools.gate({}).then(() => setTimeout(() => tools.echo({ text: 'from the timer' }), 0)); 'left running'")
      const handle = contOf(answer)
      yield* until(() => said.includes("slow") && said.includes("gate"))
      expect(yield* call(`await tools.handles.cancel('${handle}'); 'cancelled'`)).toBe("cancelled")
      expect(registry.readings.get(handle)).toEqual({ state: "cancelled" })
      // The calls in flight are kept running as a cut cell's are: each its own call handle, whose end is told.
      const flight = [...registry.readings.keys()].filter((id) => id.startsWith("h_"))
      expect(flight.map((id) => registry.readings.get(id))).toEqual([{ state: "open" }, { state: "open" }])
      yield* Deferred.succeed(opened, void 0)
      yield* Deferred.succeed(release, void 0)
      yield* until(() => flight.every((id) => registry.readings.get(id)?.state === "settled"))
      expect(flight.map((id) => registry.readings.get(id)?.state)).toEqual(["settled", "settled"])
      // Past the gate and the timer's due time: no call of the continuation after the cancel, and its handle settled no more.
      yield* pastTimers(call, registry)
      expect([...said].sort()).toEqual(["gate", "slow"])
      expect(settles.filter((id) => id === handle)).toEqual([])
    }), 30_000)

  it.scopedLive("the owner's stop of the session (each open handle cancelled) stops every live continuation of it: no call after it", () =>
    Effect.gen(function* () {
      const said: Array<string> = []
      const { registry } = yield* countingRegistry
      const { call } = yield* start({ engine: "psychoscript" }, { registry, tools: [echoOf(said)] })
      // Each one's timers are armed all the while, and one of them calls once `due` is set: after the cancel, by a later cell.
      const first = contOf(yield* call("setInterval(() => { if (globalThis.due) tools.echo({ text: 'one' }) }, 10); 'left'"))
      const second = contOf(yield* call("(async () => { while (!globalThis.due) await new Promise((r) => setTimeout(r, 10)); await tools.echo({ text: 'two' }) })(); 'left'"))
      // The registry's stop of the session cancels each of its open handles: here both, as tools.handles.cancel does.
      yield* call(`await tools.handles.cancel('${first}'); await tools.handles.cancel('${second}'); 'stopped'`)
      yield* call("globalThis.due = true; 0")
      yield* pastTimers(call, registry)
      expect([first, second].map((id) => registry.readings.get(id))).toEqual([{ state: "cancelled" }, { state: "cancelled" }])
      expect(said).toEqual([])
    }), 30_000)
})
