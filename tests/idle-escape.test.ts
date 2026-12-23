// @reads cmd/*
// Escape on an idle session stops the kernel cells that run on past its turn: no line of theirs starts after it, the
// call each waits on is interrupted, no row is left and no letter comes. The fork runs from source on a scripted model
// (cell-world.ts); the key's way to the ask made here is cmd/escape/setup.test.ts's.
import { describe } from "bun:test"
import { Effect, FileSystem, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import { HANDLES } from "../mods/wake/handle.ts"
import { kernel, readable, say, until, world } from "./cell-world.ts"
import { hangGuard } from "./hang-guard.ts"
import { Platform, run } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"

const WAIT_MS = 2_000
/** Two cells of one session, each held past its bound by a shell that would leave a mark, with a line after it that would too. */
const cell = (name: string) =>
  `await tools.shell({ command: "perl -e 'select(undef, undef, undef, 9)'; touch shell-${name}", description: "Slow ${name}" })\nawait tools.shell({ command: "touch line-${name}", description: "Mark ${name}" })\nconsole.log("done", "${name}")`

const answer = (body: string) => {
  if (!body.includes("START")) return say("Title")
  if (!body.includes("call_one")) return kernel("call_one", cell("one"))
  if (!body.includes("call_two")) return kernel("call_two", cell("two"))
  if (body.includes("AGAIN") && !body.includes("call_again")) return kernel("call_again", `await tools.shell({ command: "touch again", description: "Again" })`)
  return say("Both run on.")
}
const Listed = Schema.Struct({ handles: Schema.Array(Schema.Struct({ id: Schema.String, tool: Schema.optional(Schema.String) })) })
const Stopped = Schema.Struct({ ids: Schema.Array(Schema.String) })

describe.skipIf(!forkRuns)("escape on an idle session", () => {
  const kept = keptScratch(forkRuns, "idle-escape-")
  for (const engine of ["bun", "psychoscript"] as const)
    it.scopedLive.layer(Platform)(
      `law (${engine}): two cells run on, the session is idle: escape stops both, no mark after it, no row, no letter`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { work, client, taken, over } = yield* world(kept.dir(engine), { answer, kernel: { engine, waitMs: WAIT_MS } })
          const at = { location: { directory: work } }
          const session = yield* Effect.promise(() => client.session.create({ ...at, title: "Idle escape" }))
          const cells = Effect.promise(() => client.rpc(HANDLES).list({ sessionID: session.id }, at)).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Listed)),
            Effect.map(({ handles }) => handles.filter(({ tool }) => tool === "cell").map(({ id }) => id)),
            Effect.orDie,
          )
          yield* Effect.promise(() => client.session.prompt({ sessionID: session.id, text: "START" }))
          yield* Effect.promise(() => client.experimental.session.wait({ sessionID: session.id }))
          const running = yield* cells
          expect(running).toHaveLength(2)
          const requests = taken.length
          const { ids } = yield* Effect.promise(() => client.rpc(HANDLES).stopped({ sessionID: session.id }, at)).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Stopped)), Effect.orDie)
          expect(ids).toEqual(expect.arrayContaining([...running]))
          yield* until(cells, (rows) => rows.length === 0, "a stopped cell kept its row", 5_000)
          // The shells the cells waited on are gone, so neither leaves its mark, and no letter's turn runs.
          const slow = run(["/bin/ps", "-axww", "-o", "command="], work, { LC_ALL: "C" }).pipe(Effect.map(({ out }) => out.split("\n").filter((line) => line.includes("touch shell-"))))
          yield* until(slow, (lines) => lines.length === 0, "a stopped cell's shell ran on", 5_000)
          yield* over(session.id)
          expect(taken.slice(requests).map((each) => readable(each.body))).toEqual([])
          // A later cell of the session ran whole: what a stopped one had left to run would have run before it.
          yield* Effect.promise(() => client.session.prompt({ sessionID: session.id, text: "AGAIN" }))
          yield* over(session.id)
          expect((yield* Effect.orDie(fs.readDirectory(work))).filter((name) => /^(shell-|line-|again)/.test(name))).toEqual(["again"])
        }),
      hangGuard("fork-session"),
    )
})
