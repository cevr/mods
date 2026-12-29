// @reads cmd/*
// accept: deep (27.2 s alone on a quiet host: 1-minute load 4.8–5.4 on 12 cores; a fork service from source, killed and started again under a subagent's cell)
// accept: one at a time (each run's shells must outlast the server's end)
// A subagent whose parent has its report owes nothing (owner, 2026-12-28): a watch wakes it and it leaves a cell running
// past that turn. The turn is over, though the cell runs: a server's end cuts none, so the next start gives the subagent
// no turn, and its next turn is told the lost cell, once. A cell the turn still waits on is that turn's work, which the
// restart cut: it goes on, once. A host without `session.awaited` does not say who has reported: the turn's end is held.
import { describe } from "bun:test"
import { Array as Arr, Clock, Effect, FileSystem, Option, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import { kernel, pidOf, readable, say, until, world } from "./cell-world.ts"
import { hangGuard } from "./hang-guard.ts"
import { ENV, Platform } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"

const answer = (body: string) => {
  if (body.includes("You name conversations")) return say("Title")
  if (body.includes("call_kid") || body.includes("call_kept")) return say("Noted.")
  if (body.includes("PARENT:")) return kernel("call_kid", `await tools.subagent({ agent: "general", description: "Kid", prompt: "KID: say hi", background: true })`)
  if (!body.includes("WATCH:")) return say("KID-REPORT")
  return kernel("call_kept", `await tools.shell({ command: "sleep 47; exit 5", description: "Awaited sleeper" })\nconsole.log("after")`)
}
const LOST = /- cont_\w+ call \w+ `[^`]*`[^\n]*: lost at /g
const lostIn = (text: string) => [...text.matchAll(LOST)].length
/** The child a parent's report is of, as the host's notice names it. */
const Report = Schema.Struct({ data: Schema.Struct({ item: Schema.Struct({ payload: Schema.Struct({ metadata: Schema.Struct({ source: Schema.Literal("subagent"), childID: Schema.String }) }) }) }) })
const decodeReport = Schema.decodeUnknownOption(Report)
/** What a session's turn got to: the end of a text of the model, or a call it made. */
const Reached = Schema.Struct({ type: Schema.Literals(["session.text.ended", "session.tool.called"]), data: Schema.Struct({ sessionID: Schema.String }) })
const decodeReached = Schema.decodeUnknownOption(Reached)

describe.skipIf(!forkRuns)("a subagent that has reported, its cell running as a server ends", () => {
  const kept = keptScratch(forkRuns, "reported-cell-")
  for (const { name, waitMs, resumed, reaches, times } of [
    { name: "past its turn has no turn at the restart, and is told the loss at its next", waitMs: 2_000, resumed: 0, reaches: "session.text.ended", times: 2 },
    { name: "inside its turn goes on with that turn, once", waitMs: 600_000, resumed: 1, reaches: "session.tool.called", times: 1 },
  ])
    it.scopedLive.layer(Platform)(
      `law: one whose cell runs ${name}`,
      () =>
        Effect.gen(function* () {
          const { fork } = yield* ENV
          const says = (yield* (yield* FileSystem.FileSystem).readFileString(`${fork}/packages/plugin/src/effect/session.ts`)).includes("awaited")
          const { work, opencode, client, service, taken, heard, over } = yield* world(kept.dir(String(resumed)), { answer, kernel: { engine: "bun", waitMs } })
          const { id: parent } = yield* Effect.promise(() => client.session.create({ location: { directory: work }, title: "Parent" }))
          yield* Effect.promise(() => client.session.prompt({ sessionID: parent, text: "PARENT: go" }))
          const reports = Effect.sync(() => heard.flatMap((event) => Option.toArray(decodeReport(event))).map(({ data }) => data.item.payload.metadata.childID))
          const kid = yield* until(reports, (all) => all.length > 0, "the parent had no report", 60_000).pipe(Effect.flatMap((all) => Effect.fromOption(Arr.head(all))), Effect.orDie)
          yield* Effect.promise(() => client.experimental.session.wait({ sessionID: kid }))
          const requests = (from: number) => Effect.sync(() => taken.filter(({ at }) => at > from).map(({ body }) => readable(body)).filter((text) => text.includes("KID:") && !text.includes("PARENT:") && !text.includes("You name conversations")))
          yield* Effect.promise(() => client.session.synthetic({ sessionID: kid, text: "WATCH: run the cell" }))
          // Past its turn the model has given its last words, the second after its report; inside it, it has only made the call.
          const reached = Effect.sync(() => heard.flatMap((event) => Option.toArray(decodeReached(event))).filter(({ type, data }) => type === reaches && data.sessionID === kid))
          yield* until(reached, (all) => all.length >= times, "the watch's turn did not get there", 60_000)

          const before = yield* Clock.currentTimeMillis
          process.kill(yield* pidOf(service), "SIGKILL")
          expect(yield* opencode("service", "start")).toMatchObject({ code: 0 })
          yield* over(kid)
          if (resumed === 1) yield* until(requests(before), (all) => all.length > 0, "the cut turn did not go on", 60_000)
          // No letter is owed and no turn runs by then.
          yield* over(kid)
          const woken = yield* requests(before)
          if (says || resumed === 1) expect(woken.length).toBe(resumed)
          else expect(woken.length).toBeGreaterThan(0)
          yield* Effect.promise(() => client.session.prompt({ sessionID: kid, text: "Go on" }))
          yield* Effect.promise(() => client.experimental.session.wait({ sessionID: kid }))
          const told = yield* requests(before)
          expect(told.length).toBe(woken.length + 1)
          // The kernel's own error in the call's part tells a cell cut inside its turn.
          if (resumed === 0) expect(lostIn(told.at(-1) ?? "")).toBe(1)
        }),
      hangGuard("fork-session"),
    )
})
