// A running cell's row over the registry's public RPC, on the simulated host: the line written by `line` outlives a
// killed server and is the one its letter names; a stopped cell's row takes no line; `viewChars` cuts a long value as an answer is cut. The rules: mods/wake/memory/cell-row.test.ts.
import { expect } from "bun:test"
import { Effect } from "effect"
import * as Handles from "@dotfiles/opencode-wake/handle"
import { viewOf } from "../../mods/kernel/output.ts"
import * as Plugins from "../../sim/plugins.ts"
import { simulationTest } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const WORK = "/scratch/cell-row"
const SECOND = 1_000

simulationTest(
  "the line written before it ran is the one the letter names after a restart; a stopped cell's row takes none; a routine end starts no turn",
  Effect.gen(function* () {
    const world = World.make({ seed: 1, script: () => World.say("ok") })
    yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
    const session = yield* world.session(WORK)
    const rpc = (method: string, input: Parameters<World.World["rpc"]>[2]) => world.rpc(Handles.HANDLES, method, input, WORK)
    const open = { sessionID: session, kind: "call", tool: "continuation", line: 1, lines: 5, call: "tools.slow" }
    yield* rpc("open", { ...open, id: "cont_a" })
    yield* rpc("open", { ...open, id: "cont_b" })
    expect(yield* rpc("line", { id: "cont_a", line: 3, call: "tools.queue" })).toEqual({ written: true })
    expect(yield* rpc("cancel", { sessionID: session, id: "cont_b" })).toEqual({ cancelled: true })
    expect(yield* rpc("line", { id: "cont_b", line: 2 })).toEqual({ written: false })
    yield* world.restart
    yield* world.advance(5 * SECOND)
    const lettersOf = () => world
      .messages(session)
      .filter((message): message is Extract<World.Message, { readonly type: "synthetic" }> => message.type === "synthetic" && message.metadata["source"] === "handles")
      .map((message) => message.text)
    const letters = lettersOf()
    expect(letters).toHaveLength(1)
    expect(letters[0]).toContain("stopped in line 3 (tools.queue), which may have run in part; lines 4 to 5 did not run")
    expect(yield* rpc("list", { sessionID: session })).toEqual({ handles: [] })
    expect(yield* rpc("get", { sessionID: session, id: "cont_a" })).toEqual({ state: "unknown" })
    const asked = world.asked().length
    yield* rpc("open", { ...open, id: "cont_c" })
    yield* rpc("settle", { id: "cont_c", outcome: "succeeded", routine: true })
    yield* world.advance(5 * SECOND)
    expect(world.asked()).toHaveLength(asked)
    expect(yield* rpc("list", { sessionID: session })).toEqual({ handles: [] })
    // The kernel's own cut comes through as it is; a value nobody cut is cut once, with an answer's words.
    const long = "x".repeat(3_000)
    for (const [id, value] of [["cont_d", viewOf(long, 1_000)], ["cont_e", long]] as const) {
      yield* rpc("open", { ...open, id })
      yield* rpc("settle", { id, outcome: "succeeded", value, viewChars: 1_000 })
      yield* world.advance(5 * SECOND)
      expect(lettersOf().at(-1)?.replace(/^ {2}/gm, "")).toEndWith(viewOf(long, 1_000))
    }
  }),
)
