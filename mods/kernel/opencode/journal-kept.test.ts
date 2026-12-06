// A call kept past its hold, in its kernel call's record: the toolbox tells the journal the handle each call would be
// kept as, and the hold's `kept` marks it `→ h…` as a cut does, so a scenario or the transcript finds its handle and
// its end after the cell closed is its handle's (kernel-never-stalls row 2).
import { describe, expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Option } from "effect"
import { it } from "effect-bun-test"
import { journal, OPERATIONS_KEY } from "../operations.ts"
import { Toolbox } from "../service.ts"
import * as OpenCodeToolbox from "./toolbox.ts"

const record = journal(() => Effect.void)
const done = Deferred.makeUnsafe<void>()
const fetch = { id: "fetch", description: "Fetch", input: {}, execute: () => Deferred.await(done).pipe(Effect.as({ content: "the page" })) }

describe("a call kept at its hold, in its kernel call's record", () => {
  it.effect("is marked with its handle while the cell runs, and its end after the cell closed is its handle's", () =>
    Effect.gen(function* () {
      const tools = yield* Toolbox.use((toolbox) => toolbox.reach([]))
      const running = yield* Effect.forkChild(tools.call("fetch", {}, { explicit: false, remainingMs: 10_000, handle: "h_fetch" }))
      yield* Effect.yieldNow
      yield* Option.match(Option.fromUndefinedOr(tools.kept), { onNone: () => Effect.void, onSome: (mark) => mark("h_fetch") })
      expect(record.metadata()[OPERATIONS_KEY]).toEqual([{ tool: "fetch", status: "running", input: {}, output: "→ h_fetch", handle: "h_fetch" }])
      yield* record.close
      yield* Deferred.done(done, Exit.void)
      yield* Fiber.join(running)
      expect(Option.map(record.settled("h_fetch"), (operation) => [operation.status, operation.output, operation.handle])).toEqual(Option.some(["completed", "the page", "h_fetch"]))
    }).pipe(Effect.provide(OpenCodeToolbox.layer(OpenCodeToolbox.Source.Registry({ list: Effect.succeed([fetch]) }), record))),
  )

  it.effect("a call that already ended is not marked", () =>
    Effect.gen(function* () {
      const ended = journal(() => Effect.void)
      yield* ended.around("fetch", {}, Effect.succeed({ content: "the page" }), "h_done")
      yield* ended.kept("h_done")
      expect(ended.metadata()[OPERATIONS_KEY]).toEqual([{ tool: "fetch", status: "completed", input: {}, output: "the page" }])
    }),
  )
})
