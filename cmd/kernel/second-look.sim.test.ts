// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports; this file provides a stand-in Workers and starts no worker
// Law (wait-without-polling 2): a second look ends the turn, through the plugin on the simulated host. The kernel
// plugin's `execute.after` hook judges the model's own shell calls; beside it a stand-in shell answers a check as the
// fork's shell tool does (packages/core/src/tool/plugin/shell.ts `act`: the handle, its state and the output since
// the last look, and the same as text). A first look answers the handle; a second with nothing new, in the same turn or
// within a minute in the next, answers the terminal words; new output, a look past the minute in a later turn, and a
// look at a shell that ended answer the handle again.
import { describe, expect } from "bun:test"
import { Array as Arr, Effect, Layer, Option, Schema, Stream } from "effect"
import { Plugin, type Tool } from "@opencode/plugin/effect"
import * as FileStoreFiles from "@dotfiles/opencode-kernel/filestore/files"
import * as OpenCodeCellTimes from "@dotfiles/opencode-kernel/opencode/cell-times"
import * as OpenCodeSessions from "@dotfiles/opencode-kernel/opencode/sessions"
import * as OpenCodeSnapshots from "@dotfiles/opencode-kernel/opencode/snapshots"
import { TURN_ENDS } from "@dotfiles/opencode-kernel/second-look"
import { Workers } from "@dotfiles/opencode-kernel/service"
import { make } from "./server.ts"
import { answers } from "../../sim/readings.ts"
import { simulationBudget } from "../../sim/budget.ts"
import { simulationTest } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const WORK = "/scratch/second-look"
const SECOND = 1_000

/** No cell runs here: the model calls the shell directly. */
const idleWorkers = Layer.succeed(
  Workers,
  Workers.of({
    alive: () => Effect.succeed(false),
    start: () => Effect.void,
    evaluate: () => Effect.die("no cell runs in this test"),
    snapshot: () => Effect.succeed({ bindings: [], omitted: [] }),
    restore: () => Effect.succeed([]),
    reopen: () => Effect.succeedNone,
    stop: () => Effect.void,
  }),
)

/** The one shell the stand-in knows: whether it runs, and output it has not shown yet. */
interface StandIn {
  state: "running" | "exited"
  unread: string
  next: number
}
const shell: StandIn = { state: "running", unread: "", next: 0 }

const ShellInput = Schema.Struct({
  action: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
  ms: Schema.optionalKey(Schema.Finite),
})

/** The fork shell's handle, as a check answers it. */
const ShellHandle = Schema.Struct({
  id: Schema.String,
  state: Schema.Literals(["running", "exited"]),
  runtimeMs: Schema.Number,
  next: Schema.Number,
  truncated: Schema.Boolean,
  output: Schema.String,
})

const kernel = make(
  (ctx) =>
    Layer.mergeAll(
      idleWorkers,
      OpenCodeSnapshots.layer(ctx.storage),
      OpenCodeSessions.fromContext(ctx),
      FileStoreFiles.layer,
      OpenCodeCellTimes.layer(ctx.storage),
      OpenCodeCellTimes.noticesFromContext(ctx),
    ),
  () => Stream.never,
)

/** The kernel, and beside it a shell that answers a check of sh_1 as the fork's does. */
const kernelWithShell = Plugin.define({
  id: kernel.id,
  effect: Effect.fn("SecondLook.install")(function* (ctx) {
    yield* kernel.effect(ctx)
    yield* ctx.tool.transform((editor) =>
      editor.add({
        name: "shell",
        description: "Checks a shell.",
        input: ShellInput,
        output: ShellHandle,
        execute: (input) =>
          Effect.sync(() => {
            const output = shell.unread
            shell.next += output.length
            shell.unread = ""
            const handle = { id: Option.getOrElse(Option.fromUndefinedOr(input.id), () => "sh_1"), state: shell.state, runtimeMs: 1, next: shell.next, truncated: false, output }
            const header: Tool.Content = { type: "text", text: `${handle.id} ${handle.state} · next ${handle.next}` }
            const shown: Tool.Content = { type: "text", text: output || "(no new output)" }
            return { output: handle, content: [header, shown] }
          }),
      }),
    )
  }),
})

/** The model: each "Look at sh_1" the conversation has not yet run is one check of sh_1; then a line. */
const script: World.Script = (request) => {
  const asks = request.text.split("Look at sh_1").length - 1
  const ran = request.text.split("\ntool ").length - 1
  if (request.kind !== "primary" || ran >= asks) return World.say("ok")
  return World.call(`call_${ran + 1}`, "shell", { action: "check", id: "sh_1" })
}

describe("a second look at a running shell", () => {
  simulationTest(
    "law: a second look with nothing new ends the turn; a first look, new output, a later turn past the minute and an ended shell answer as before",
    Effect.gen(function* () {
      Object.assign(shell, { state: "running", unread: "", next: 0 })
      const world = World.make({ seed: 1, script })
      yield* world.load(kernelWithShell, { directory: WORK, options: { codeOnly: false } })
      const session = yield* world.session(WORK)
      const said = () => answers(world, session, "shell")
      const ends = (text: string) => text.startsWith(TURN_ENDS)
      const lastEnds = () => Option.exists(Arr.last(said()), ends)
      const settle = world.until(() => !(world.sessions.get(session)?.running ?? false), 60 * SECOND, 100)

      // One turn, two looks: the first answers the handle, the second the terminal words.
      yield* world.prompt(session, "Look at sh_1. Look at sh_1.")
      yield* settle
      expect(said().map(ends)).toEqual([false, true])

      // The next turn within the minute, still nothing new: it ends too.
      yield* world.advance(10 * SECOND)
      yield* world.prompt(session, "Look at sh_1.")
      yield* settle
      expect(lastEnds()).toBe(true)

      // New output: the look answers it.
      shell.unread = "compiled\n"
      yield* world.prompt(session, "Look at sh_1.")
      yield* settle
      expect(said().at(-1)).toContain("compiled")

      // A later turn past the minute: a first look again.
      yield* world.advance(61 * SECOND)
      yield* world.prompt(session, "Look at sh_1.")
      yield* settle
      expect(lastEnds()).toBe(false)

      // The shell ended: the look answers its end, however soon.
      shell.state = "exited"
      yield* world.prompt(session, "Look at sh_1.")
      yield* settle
      expect(said().at(-1)).toContain("exited")
    }),
    simulationBudget(30_000),
  )
})
