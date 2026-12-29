// @reads cmd/*
// accept: deep (19.4 s alone on a quiet host: 1-minute load 4.8–5 on 12 cores; a fork service from source, started, killed and started again while two sessions' cells run)
// accept: one at a time (each run's shells must outlast the server's end)
// A server's end starts no turn in an idle session (owner, 2026-12-28): each of two sessions has a cell running on, which
// awaits a shell, as the server is killed. The cell of one is its newest task's: that session has one turn, which tells
// it both. The other has been asked something else since: it has none, and its next prompt's turn tells it both, once.
// A fork without `session.awaited` cannot say which work is open, so there the letter wakes both, as it always did.
import { describe } from "bun:test"
import { Clock, Effect, FileSystem } from "effect"
import { expect, it } from "effect-bun-test"
import { kernel, pidOf, readable, say, toJson, until, world } from "./cell-world.ts"
import { hangGuard } from "./hang-guard.ts"
import { ENV, Platform } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"

const COMMAND = "sleep 41; exit 5"
const answer = (body: string) => {
  if (body.includes("You name conversations")) return say("Idle")
  if (!body.includes("call_kept")) return kernel("call_kept", `await tools.shell({ command: ${toJson(COMMAND)}, description: "Awaited sleeper" })\nconsole.log("after")`)
  return say("Noted.")
}
/** A handle's letter that tells a lost call, and the host's notice of a shell the server's end cancelled. */
const LOST = /- cont_\w+ call \w+ `[^`]*`[^\n]*: lost at /g
const NOTICE = /state="cancelled" command="sleep 41; exit 5">/g
const count = (text: string, what: RegExp) => [...text.matchAll(what)].length

describe.skipIf(!forkRuns)("two idle sessions whose cells a server's end lost", () => {
  const kept = keptScratch(forkRuns, "idle-restart-")
  it.scopedLive.layer(Platform)(
    "law: only the one still on that task has a turn; the other is told once, at its next",
    () =>
      Effect.gen(function* () {
        const { fork } = yield* ENV
        const says = (yield* (yield* FileSystem.FileSystem).readFileString(`${fork}/packages/plugin/src/effect/session.ts`)).includes("awaited")
        const { work, opencode, client, service, taken, over } = yield* world(kept.dir("kill"), { answer, kernel: { engine: "bun", waitMs: 2_000 } })
        const ask = (sessionID: string, text: string) =>
          Effect.promise(() => client.session.prompt({ sessionID, text })).pipe(Effect.andThen(Effect.promise(() => client.experimental.session.wait({ sessionID }))))
        const [left, open] = yield* Effect.all([Effect.promise(() => client.session.create({ location: { directory: work }, title: "Left" })), Effect.promise(() => client.session.create({ location: { directory: work }, title: "Open" }))])
        yield* ask(left.id, "LEFT: run the cell")
        yield* ask(left.id, "Now something else")
        yield* ask(open.id, "OPEN: run the cell")
        const before = yield* Clock.currentTimeMillis
        const since = (mark: string) => Effect.sync(() => taken.filter((each) => each.at > before).map((each) => readable(each.body)).filter((each) => each.includes(mark) && !each.includes("You name conversations")))
        process.kill(yield* pidOf(service), "SIGKILL")
        expect(yield* opencode("service", "start")).toMatchObject({ code: 0 })
        yield* until(since("OPEN:"), (all) => all.length > 0, "the session on that task had no turn", 90_000)
        yield* over(open.id)
        // A cell's row goes once its letter is in the session's inbox: a turn it starts has started.
        yield* over(left.id)
        const woken = yield* since("OPEN:")
        expect(woken.map((text) => [count(text, LOST), count(text, NOTICE)])).toEqual([[1, 1]])
        expect((yield* since("LEFT:")).length).toBe(Number(!says))
        yield* ask(left.id, "Go on")
        // One turn more, the prompt's, which has both: neither waits behind it for a turn of its own.
        const told = yield* since("LEFT:")
        expect(told.map((text) => [count(text, LOST), count(text, NOTICE)])).toEqual(Array.from({ length: 1 + Number(!says) }, () => [1, 1]))
      }),
    hangGuard("fork-session"),
  )
})
