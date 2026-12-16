// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports; this file provides a stand-in Workers and starts no worker
// Law K3 (kernel-never-stalls): while a root's cell waits on a slow tool call, what the owner sends and what a wake
// steers in reach the model within the hold, never after the call's own time. The host reads a session's inbox
// only between a turn's steps (sim/host.ts, the fork's session/inbox.ts; host law `mail`), so the time a cell holds
// its kernel call is the time the owner's prompt waits: the kernel has to give the call back.
//
// The kernel plugin on the simulated host, its real model and toolbox; the workers are a stand-in whose cell
// `slow <seconds>` makes one call of the world's `slow` tool as the model gives it to a cell (`cell.call`) and ends
// with its answer or its failure, as a real cell's await does. Red at 1b4cfb16: the call is held for the tool's
// whole 600 s (a real worker's waiting clock would cut it at WAIT_MS, 120 s, and retire the kernel).
import { describe, expect } from "bun:test"
import { Cause, Effect, Exit, Layer, Option, Schema, Stream } from "effect"
import { Plugin } from "@opencode/plugin/effect"
import * as FileStoreFiles from "@dotfiles/opencode-kernel/filestore/files"
import * as OpenCodeCellTimes from "@dotfiles/opencode-kernel/opencode/cell-times"
import * as OpenCodeSessions from "@dotfiles/opencode-kernel/opencode/sessions"
import * as OpenCodeSnapshots from "@dotfiles/opencode-kernel/opencode/snapshots"
import { type CellResult, Workers } from "@dotfiles/opencode-kernel/service"
import { make } from "./server.ts"
import * as Plugins from "../../sim/plugins.ts"
import { simulationBudget } from "../../sim/budget.ts"
import { simulationTest } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const WORK = "/scratch/turn-held"
const SECOND = 1_000
/** The most one tool call may hold a root's cell: the owner's "about 10 seconds". */
const HOLD_CAP_MS = 10 * SECOND
/** How long the world's slow tool takes: past every bound the kernel has today. */
const SLOW_SECONDS = 600
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** Workers whose cell `slow <seconds>` makes one call of the `slow` tool and ends with what it answered; any other cell runs to its end. */
const callingWorkers = Layer.sync(Workers, () => {
  const alive = new Set<string>()
  const ran = (display: string, ok = true): CellResult => ({ ok, output: "", display, truncated: false, bindings: [], attached: [] })
  return Workers.of({
    alive: (session) => Effect.sync(() => alive.has(session)),
    start: (session) => Effect.sync(() => void alive.add(session)),
    evaluate: (_session, cell) =>
      Effect.gen(function* () {
        const asked = Option.map(Option.fromNullishOr(/^slow (\d+)$/.exec(cell.source)), (match) => Number(match[1]))
        if (Option.isNone(asked)) return ran("ran")
        const exit = yield* Effect.exit(cell.call("slow", { seconds: asked.value }, { explicit: false, remainingMs: Number.POSITIVE_INFINITY }))
        if (Exit.isSuccess(exit)) return ran(encodeJson(exit.value))
        return ran(String(Cause.squash(exit.cause)), false)
      }),
    snapshot: () => Effect.succeed({ bindings: [], omitted: [] }),
    restore: () => Effect.succeed([]),
    reopen: () => Effect.succeedNone,
    stop: (session) => Effect.sync(() => void alive.delete(session)),
  })
})

const kernel = make(
  (ctx) =>
    Layer.mergeAll(
      callingWorkers,
      OpenCodeSnapshots.layer(ctx.storage),
      OpenCodeSessions.fromContext(ctx),
      FileStoreFiles.layer,
      OpenCodeCellTimes.layer(ctx.storage),
      OpenCodeCellTimes.noticesFromContext(ctx),
    ),
  () => Stream.never,
)

/** The kernel, and beside it the world's `slow` tool: it answers after `seconds` of the world's clock. */
const kernelWithSlowTool = Plugin.define({
  id: kernel.id,
  effect: Effect.fn("TurnHeld.install")(function* (ctx) {
    yield* kernel.effect(ctx)
    yield* ctx.tool.transform((editor) =>
      editor.add({
        name: "slow",
        description: "Answers after the seconds it is given.",
        input: Schema.Struct({ seconds: Schema.Finite }),
        execute: ({ seconds }) => Effect.sleep(seconds * SECOND).pipe(Effect.as({ content: [{ type: "text" as const, text: "slow answered" }] })),
      }),
    )
  }),
})

/** The model: `Run slow <n>` the conversation has not yet run is one kernel call of that code; anything else, a line. */
const script: World.Script = (request) => {
  const asks = [...request.text.matchAll(/Run (slow \d+)/g)].map((match) => match[1] ?? "")
  const ran = request.text.split("\ntool ").length - 1
  return Option.match(Option.liftPredicate(asks.at(-1) ?? "", () => request.kind === "primary" && ran < asks.length), {
    onNone: () => World.say("ok"),
    onSome: (code) => World.call(`call_${asks.length}`, "kernel", { code }),
  })
}

describe("a root's turn is never held by one tool call", () => {
  simulationTest(
    "law K3: an owner's prompt and a wake's letter sent while a root's cell waits on a slow call are read by the model within the hold",
    Effect.gen(function* () {
      const world = World.make({ seed: 1, script })
      yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
      yield* world.load(kernelWithSlowTool, { directory: WORK, options: { codeOnly: false } })
      const session = yield* world.session(WORK)
      yield* world.prompt(session, `Run slow ${SLOW_SECONDS}`)
      const started = world.now()
      expect(world.sessions.get(session)?.running).toBe(true)
      yield* world.prompt(session, "owner: are you there")
      yield* world.synthetic(session, "wake: a job ended")
      const read = (text: string) => world.asked().some((request) => request.sessionID === session && request.text.includes(text))
      yield* world.until(() => read("owner: are you there") && read("wake: a job ended"), 2 * SLOW_SECONDS * SECOND, 100)
      const held = world.now() - started
      // The probe's number, in the failure: how long the owner's prompt waited behind the cell.
      expect(held, `turn-held: the owner's prompt and the wake were read ${held} ms after they were sent`).toBeLessThanOrEqual(HOLD_CAP_MS + SECOND)
    }),
    simulationBudget(60_000),
  )

  simulationTest(
    "law K4: an owner's prompt sent while a root's cell waits on a call gives the cell back at once: the model reads it within a second",
    Effect.gen(function* () {
      const world = World.make({ seed: 1, script })
      yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
      yield* world.load(kernelWithSlowTool, { directory: WORK, options: { codeOnly: false } })
      const session = yield* world.session(WORK)
      yield* world.prompt(session, `Run slow ${SLOW_SECONDS}`)
      // Well inside the hold: the prompt itself, not the hold, is what gives the cell back.
      yield* world.advance(2 * SECOND)
      const sent = world.now()
      yield* world.prompt(session, "owner: stop that")
      yield* world.until(() => world.asked().some((request) => request.sessionID === session && request.text.includes("owner: stop that")), 2 * SLOW_SECONDS * SECOND, 100)
      expect(world.now() - sent).toBeLessThanOrEqual(SECOND)
    }),
    simulationBudget(60_000),
  )
})
