// @reads cmd/*
// accept: deep (3.4 s alone on a quiet host: 1-minute load 8–8.3 on 12 cores; a fork service from source, three sessions' turns)
// accept: one at a time (the model holds two turns open while their alarms fire)
// An alarm in notify mode starts no turn, though the OS backstop fires it (the wakes' `due` call over HTTP, as
// mods/wake/cron/fire.ts makes it) while the session's turn runs: the host starts a turn for whatever a turn leaves in its
// inbox, so the notice waits for the session's next request, in that turn or the next, and is read there once.
import { describe } from "bun:test"
import { Deferred, Effect, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import { Base64 } from "effect/encoding"
import { HttpClient, HttpClientRequest } from "effect/http"
import { WAKES } from "../mods/wake/wake.ts"
import { kernel, readable, say, until, world } from "./cell-world.ts"
import { hangGuard } from "./hang-guard.ts"
import { Platform } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"

const NOTE = "the sign-in expired"
/** The turn of GOES makes a call once the model may answer, so it has a request more; the turn of ENDS answers and ends. */
const GOES = "GOES: run the cell"
const ENDS = "ENDS: say done"
const IDLE = "IDLE: say done"
const answer = (body: string) => {
  if (body.includes("You name conversations")) return say("Named")
  if (body.includes(GOES) && !body.includes("call_go")) return kernel("call_go", `console.log("on")`)
  return say("Noted.")
}
const Placed = Schema.Struct({ output: Schema.Struct({ id: Schema.String }) })
const Fired = Schema.Struct({ output: Schema.Struct({ outcome: Schema.String }) })

describe.skipIf(!forkRuns)("a notice the OS backstop fires", () => {
  const kept = keptScratch(forkRuns, "backstop-notice-")
  it.scopedLive.layer(Platform)(
    "law: into a running turn it gives no turn more and is read once, in that turn's next request or the next turn; into an idle session it starts none",
    () =>
      Effect.gen(function* () {
        const held = yield* Deferred.make<void>()
        const waits = (body: string) => Effect.when(Deferred.await(held), Effect.sync(() => (body.includes(GOES) || body.includes(ENDS)) && !body.includes("You name conversations")))
        const { work, client, service, taken } = yield* world(kept.dir("notice"), { answer, waits, kernel: { engine: "bun" } })
        // A failed law ends the held turns too: the model's server closes once every answer went.
        yield* Effect.addFinalizer(() => Deferred.succeed(held, void 0))
        /** The wakes' `method`, called as the OS job calls it. */
        const call = (method: "set" | "due", input: Schema.Json) =>
          HttpClientRequest.post(new URL(`/api/rpc/${encodeURIComponent(WAKES.id)}/${method}`, service.url)).pipe(
            HttpClientRequest.setUrlParams({ "location[directory]": work }),
            HttpClientRequest.setHeader("authorization", `Basic ${Base64.encode(`opencode:${service.password}`)}`),
            HttpClientRequest.bodyJsonUnsafe({ input }),
            HttpClient.execute,
            Effect.flatMap((response) => response.json),
          )
        const backstopFires = (sessionID: string) =>
          Effect.gen(function* () {
            const { output } = yield* Effect.flatMap(call("set", { sessionID, wake: { mode: "notify", afterSeconds: 0, note: NOTE } }), Schema.decodeUnknownEffect(Placed))
            return (yield* Effect.flatMap(call("due", { id: output.id }), Schema.decodeUnknownEffect(Fired))).output.outcome
          })
        const start = (text: string) =>
          Effect.gen(function* () {
            const { id } = yield* Effect.promise(() => client.session.create({ location: { directory: work }, title: text }))
            yield* prompt(id, text)
            return id
          })
        const prompt = (sessionID: string, text: string) => Effect.promise(() => client.session.prompt({ sessionID, text }))
        const wait = (sessionID: string) => Effect.promise(() => client.experimental.session.wait({ sessionID }))
        /** How many times each request of the session's turns has the note, in the order they came. */
        const read = (mark: string) =>
          Effect.sync(() => taken.map(({ body }) => readable(body)).filter((body) => body.includes(mark) && !body.includes("You name conversations")).map((body) => body.split(NOTE).length - 1))

        const idle = yield* start(IDLE)
        yield* wait(idle)
        const [goes, ends] = yield* Effect.all([start(GOES), start(ENDS)])
        for (const mark of [GOES, ENDS]) yield* until(read(mark), (all) => all.length > 0, `${mark} did not start`, 60_000)
        const outcomes = yield* Effect.forEach([goes, ends, idle], backstopFires)
        yield* Deferred.succeed(held, void 0)
        // What a turn leaves unread starts the next as it ends: the wait is for that turn too.
        yield* Effect.forEach([goes, ends, idle], wait)
        expect({ goes: yield* read(GOES), ends: yield* read(ENDS), idle: yield* read(IDLE) }).toEqual({ goes: [0, 1], ends: [0], idle: [0] })
        // The idle session's row may have fired its alarm before the job's call.
        expect(outcomes).toEqual(["pending", "pending", expect.stringMatching(/^(fired|gone)$/)])
        for (const id of [goes, ends, idle]) {
          yield* prompt(id, "Go on")
          yield* wait(id)
        }
        expect({ goes: yield* read(GOES), ends: yield* read(ENDS), idle: yield* read(IDLE) }).toEqual({ goes: [0, 1, 1], ends: [0, 1], idle: [0, 1] })
      }),
    hangGuard("fork-session"),
  )
})
