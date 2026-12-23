// The rows of running cells in the wakes' registry (mods/kernel/CELL-OUTLIVES-TURN.md), on the simulated host: one while
// a cell runs on, none once its end is told; and a cell whose server went is told by the line its row holds. The rows
// are opened and settled over HANDLES, the registry's public RPC, as the kernel does. cell-laws.ts says what is owed.
import { describe } from "bun:test"
import { Effect, Formatter, Schema } from "effect"
import * as Handles from "@dotfiles/opencode-wake/handle"
import type { Message } from "../../sim/host.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as World from "../../sim/world.ts"
import { law, must } from "./cell-laws.ts"

const WORK = "/scratch/cell-rows"
const SECOND = 1_000
const CELL = "cont_cell"
const Listed = Schema.decodeUnknownSync(Schema.Struct({ handles: Schema.Array(Schema.Struct({ id: Schema.String, state: Schema.String })) }))

/** A session with one running cell's row, which stands at line 2. */
const running = Effect.gen(function* () {
  const world = World.make({ seed: 1, script: () => World.say("ok") })
  yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
  const session = yield* world.session(WORK)
  yield* world.rpc(Handles.HANDLES, "open", { id: CELL, sessionID: session, kind: "call", tool: "continuation", note: "Start the run", line: 2 }, WORK)
  const rows = world.rpc(Handles.HANDLES, "list", { sessionID: session }, WORK).pipe(Effect.map((listed) => Listed(listed).handles.filter((each) => each.id === CELL)))
  const letters = () =>
    world.messages(session).filter((message): message is Extract<Message, { readonly type: "synthetic" }> => message.type === "synthetic" && message.metadata["source"] === "handles")
  const told = world.advance(3 * SECOND).pipe(Effect.andThen(world.until(() => letters().length > 0 && world.sessions.get(session)?.running !== true, 60 * SECOND, 100)))
  return { world, rows, letters, told }
})

describe("a running cell's row", () => {
  law("RowEndsWithItsCell", "one row while the cell runs, none once its end is told", () =>
    Effect.gen(function* () {
      const { world, rows, letters, told } = yield* running
      yield* must((yield* rows).length === 1, "the running cell has no row")
      yield* world.rpc(Handles.HANDLES, "settle", { id: CELL, outcome: "succeeded", value: "the rest" }, WORK)
      yield* told
      yield* must(letters().length === 1 && letters()[0]?.text.includes("the rest") === true, `not one letter with the rest: ${letters().length}`)
      const left = yield* rows
      yield* must(left.length === 0, `the ended cell is still a row: ${Formatter.formatJson(left)}`)
    }),
  )

  law("LostRowNamesItsLine", "a cell whose server went is told once, by the line its row holds", () =>
    Effect.gen(function* () {
      const { world, letters, told } = yield* running
      yield* world.restart
      yield* told
      const said = letters().map((letter) => letter.text).join("\n")
      yield* must(letters().length === 1, `not one letter: ${letters().length}`)
      yield* must(said.includes("line 2") && said.includes("did not run"), `the letter does not name the line: ${said}`)
    }),
  )
})
