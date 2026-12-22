// The world of the shell-end laws (shell-end.sim.test.ts, shell-end-orders.sim.test.ts: split so each file keeps its CPU
// budget): the wakes and the kernel plugin on the simulated host, whose shell answers handles as the fork's does, and a
// stand-in worker that runs a cell written as a list of steps, its calls made through the kernel's real toolbox.
import { expect } from "bun:test"
import { Effect, Exit, Layer, Option, Schema, Stream } from "effect"
import { Plugin } from "@opencode/plugin/effect"
import * as FileStoreFiles from "../../mods/kernel/filestore/files.ts"
import * as OpenCodeCellTimes from "../../mods/kernel/opencode/cell-times.ts"
import * as OpenCodeSessions from "../../mods/kernel/opencode/sessions.ts"
import * as OpenCodeSnapshots from "../../mods/kernel/opencode/snapshots.ts"
import { type CellResult, Workers } from "../../mods/kernel/service.ts"
import { make } from "../kernel/server.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as World from "../../sim/world.ts"

const WORK = "/scratch/shell-end"
export const SECOND = 1_000

/** A cell's steps: a call of the shell (its failure caught, as `try` does), or time that passes. `$id` is the shell the session started last. */
const Step = Schema.Union([Schema.Struct({ sleep: Schema.Finite }), Schema.Struct({ shell: Schema.Record(Schema.String, Schema.Json) })])
export type Step = typeof Step.Type
const Cell = Schema.fromJsonString(Schema.Array(Step))
const encodeCell = Schema.encodeSync(Cell)
const decodeCell = Schema.decodeUnknownSync(Cell)
export const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const decodeStarted = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))

/** Workers whose cell is its steps, run one after another. */
const steppingWorkers = Layer.sync(Workers, () => {
  const alive = new Set<string>()
  const shells = new Map<string, string>()
  const ran = (display: string): CellResult => ({ ok: true, output: "", display, truncated: false, bindings: [], attached: [] })
  return Workers.of({
    alive: (session) => Effect.sync(() => alive.has(session)),
    start: (session) => Effect.sync(() => void alive.add(session)),
    evaluate: (session, cell) =>
      Effect.gen(function* () {
        const shown: Array<string> = []
        for (const step of decodeCell(cell.source)) {
          if ("sleep" in step) {
            yield* Effect.delay(Effect.void, step.sleep)
            continue
          }
          const input = { ...step.shell, ...Option.match(Option.fromUndefinedOr(step.shell["action"]), { onNone: () => ({}), onSome: () => ({ id: shells.get(session) ?? "" }) }) }
          const exit = yield* Effect.exit(cell.call("shell", input, { explicit: false, remainingMs: Number.POSITIVE_INFINITY }))
          if (Exit.isFailure(exit)) {
            shown.push("caught")
            continue
          }
          for (const started of Option.toArray(decodeStarted(exit.value))) shells.set(session, started.id)
          shown.push(encodeJson(exit.value))
        }
        return ran(shown.join("\n"))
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
      steppingWorkers,
      OpenCodeSnapshots.layer(ctx.storage),
      OpenCodeSessions.fromContext(ctx),
      FileStoreFiles.layer,
      OpenCodeCellTimes.layer(ctx.storage),
      OpenCodeCellTimes.noticesFromContext(ctx),
    ),
  () => Stream.never,
)

/** The kernel as every agent's runtime (`codeOnly`'s part of it the world models): a cell's calls run through the registry and its hooks. */
const runtimeKernel = Plugin.define({
  id: kernel.id,
  effect: Effect.fn("ShellEnd.install")(function* (ctx) {
    yield* kernel.effect(ctx)
    yield* ctx.tool.transform((editor) =>
      editor.update("kernel", (tool) => {
        tool.options = { codemode: false, runtime: true }
      }),
    )
  }),
})

/** The model: the cells a prompt asks for (`cells: <JSON>`), one a step while no turn end came between, then a line. */
const scriptOf =
  (cells: ReadonlyArray<ReadonlyArray<Step>>): World.Script =>
  (request) => {
    const ran = request.text.split("\ntool ").length - 1
    return Option.match(Option.filter(Option.fromUndefinedOr(cells[ran]), () => request.kind === "primary"), {
      onNone: () => World.say("ok"),
      onSome: (steps) => World.call(`call_${ran + 1}`, "kernel", { code: encodeCell(steps) }),
    })
  }

export const check: Step = { shell: { action: "check" } }
export const wait = (ms: number): Step => ({ shell: { action: "wait", ms } })

/** The two ways a shell comes to run in the background. */
export const STARTS = {
  background: (seconds: number): Step => ({ shell: { command: `sleep ${seconds}`, background: true } }),
  "a foreground call moved there": (seconds: number): Step => ({ shell: { command: `sleep ${seconds}`, timeout: 1_000 } }),
} as const

/** A number in [low, high), from the seed. */
export const drawn = (seed: number, salt: number, low: number, high: number) => {
  const mixed = Math.imul(seed * 2_654_435_761 + salt * 40_503, 2_246_822_519) >>> 0
  return low + (mixed % (high - low))
}

/** One session under `parent` (none: a root) that runs `cells`, left until nothing happens for two minutes; what it was told. */
export const played = (seed: number, cells: ReadonlyArray<ReadonlyArray<Step>>, child: boolean) =>
  Effect.gen(function* () {
    const world = World.make({ seed, script: scriptOf(cells) })
    yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
    yield* world.load(runtimeKernel, { directory: WORK, options: { codeOnly: false } })
    const root = yield* world.session(WORK)
    const session = yield* Option.match(Option.liftPredicate(root, () => child), { onNone: () => Effect.succeed(root), onSome: (parentID) => world.session(WORK, { parentID }) })
    const told = () => world.sessions.get(session)?.messages.filter((message) => message.type === "synthetic" && message.metadata["source"] === "shell").length ?? 0
    const requests = () => world.asked().filter((request) => request.sessionID === session && request.kind === "primary")
    yield* world.prompt(session, "go")
    yield* world.advance(120 * SECOND)
    expect(world.sessions.get(session)?.running).toBe(false)
    return { world, session, told, requests }
  })

/** Whether a request carries the shell's end: a call's answer or a notice that says it exited or was killed. */
export const reads = (text: string) => /exited 0|"state":"(?:exited|killed)"|finished \(exit 0\)|\(killed\)/.test(text)
