// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports run the psychoscript worker
// A cell's continuation through the kernel plugin (the composition root, its real model and a real psychoscript
// worker), with the wakes' handle registry stood in: a cell that leaves work running answers at once, naming its
// continuation as a handle the registry holds open; no cell is held while it runs; its end settles that handle once,
// with what it wrote, which is what wakes the session (the registry's letter: cut.sim.test.ts).
import { describe, expect } from "bun:test"
import { Effect, Option, Schedule, Schema } from "effect"
import { it } from "effect-bun-test"
import type { Json } from "@dotfiles/opencode-kernel/frame"
import { type Listed, type Registry, standInRegistry, start } from "./host.fixture.ts"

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

/** Polls `done` every 25 ms, at most `ms`: a bound that only stops a test that would hang. */
const within = (done: () => boolean, ms: number) =>
  Effect.timeoutOption(Effect.repeat(Effect.sync(done), { schedule: Schedule.spaced(25), until: (ok) => ok }), ms)

describe("a cell's continuation on psychoscript, through the plugin", () => {
  it.scopedLive("sleep, then a tool call: the turn ends at once, no cell is held, and the continuation's end settles its handle once with its output", () =>
      Effect.gen(function* () {
        const said: Array<string> = []
        const { registry, settles } = yield* countingRegistry
        const { call } = yield* start({ engine: "psychoscript" }, { registry, tools: [echoOf(said)] })
        const answer = yield* call("(async () => { await new Promise((r) => setTimeout(r, 400)); const got = await tools.echo({ text: 'hi' }); console.log(got) })(); 'left running'")
        const handle = Option.getOrElse(Option.fromNullishOr(/cont_\w+/.exec(answer)?.[0]), () => "none")
        expect(answer).toContain(`continuation → ${handle}`)
        expect(registry.readings.get(handle)).toEqual({ state: "open" })
        // No cell is held: the next cell runs while the continuation sleeps, and its tool is not yet called.
        expect(yield* call("1 + 1")).toBe("2")
        expect(said).toEqual([])
        yield* within(() => registry.readings.get(handle)?.state === "settled", 10_000)
        expect(registry.readings.get(handle)).toEqual({ state: "settled", disposition: "succeeded", value: "echo hi" })
        expect(said).toEqual(["hi"])
        expect(settles.filter((id) => id === handle)).toEqual([handle])
      }), 30_000)
})
