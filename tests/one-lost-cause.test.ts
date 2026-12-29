// @reads cmd/*
// accept: deep (19.5 s alone on a quiet host: 1-minute load 5–5.4 on 12 cores; a fork service from source, killed and started again under ten sessions' cells and turns)
// accept: one at a time (each run's shells must outlast the server's end)
// One lost cause is one turn (owner, 2026-12-28). A server is killed under cells that wait on shells: the host tells each
// session the end of its shell, the mods the loss of its cell, and the one turn the session has for it reads both, in its
// first request. So in a root still on that task, in a root cut mid-turn (whose resumed turn it is) and in a subagent that
// owes its report. The model takes its time, as a real one does: a letter that comes while it answers is a turn more.
// A notice left while that turn runs (the pool's sign-in alarm at a server's start) starts none: the next turn reads it.
import { describe } from "bun:test"
import { Clock, Deferred, Effect, FileSystem, Option } from "effect"
import { expect, it } from "effect-bun-test"
import { kernel, pidOf, readable, say, toJson, until, world } from "./cell-world.ts"
import { hangGuard } from "./hang-guard.ts"
import { ENV, Platform } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"

const COMMAND = "sleep 47; exit 5"
/** The cell of a session: it awaits its shell's call, or the handle of a shell it left in the background. */
const AWAITS = `await tools.shell({ command: ${toJson(COMMAND)}, description: "Awaited sleeper" })\nconsole.log("after")`
const WAITS = `const shell = await tools.shell({ command: ${toJson(COMMAND)}, description: "Awaited sleeper", background: true })\nawait shell.wait(60_000)\nconsole.log("after")`
const kindOf = (body: string) => {
  if (body.includes(" WAITS:")) return { name: "WAITS", code: WAITS }
  return { name: "AWAITS", code: AWAITS }
}
const answer = (body: string) => {
  if (body.includes("You name conversations")) return say("Idle")
  const kind = kindOf(body)
  if (body.includes("PARENT ")) {
    if (body.includes("call_kid")) return say("Noted.")
    return kernel("call_kid", `await tools.subagent({ agent: "general", description: "Kid", prompt: "KID ${kind.name}: run the cell", background: true })`)
  }
  if (body.includes("call_kept")) return say("Noted.")
  return kernel("call_kept", kind.code)
}
/** A handle's letter that tells a lost call, the host's notice of a shell the server's end cancelled, and the alarm's. */
const LOST = /- cont_\w+ call \w+ `[^`]*`[^\n]*: lost at /g
const NOTICE = /state="cancelled" command="sleep 47; exit 5">/g
const NOTE = /the sign-in expired/g
const count = (text: string, what: RegExp) => [...text.matchAll(what)].length

describe.skipIf(!forkRuns)("sessions whose cells a server's end lost, on a model that takes its time", () => {
  const kept = keptScratch(forkRuns, "one-turn-")
  it.scopedLive.layer(Platform)(
    "law: one lost cause gives a session one turn, whose first request has the host's notice and the letter; a notice left meanwhile gives none",
    () =>
      Effect.gen(function* () {
        const { fork } = yield* ENV
        const says = (yield* (yield* FileSystem.FileSystem).readFileString(`${fork}/packages/plugin/src/effect/session.ts`)).includes("awaited")
        /** The sessions, by mark, the model holds its answer from since their cell's call, until each one's latch opens. */
        const holds = new Map<string, Deferred.Deferred<void>>()
        const waits = (body: string) => Effect.forEach([...holds].filter(([mark]) => body.includes("call_kept") && body.includes(mark)), ([, latch]) => Deferred.await(latch), { discard: true })
        const hold = (mark: string) => Effect.map(Deferred.make<void>(), (latch) => holds.set(mark, latch))
        const { work, opencode, client, service, taken, lettered, over, ended, waitingChild, notify } = yield* world(kept.dir("kill"), { answer, waits, kernel: { engine: "bun", waitMs: 2_000 } })
        const start = (mark: string) =>
          Effect.gen(function* () {
            const { id } = yield* Effect.promise(() => client.session.create({ location: { directory: work }, title: mark }))
            yield* prompt(id, `${mark}: run the cell`)
            return { id, mark: `${mark}:` }
          })
        const prompt = (sessionID: string, text: string) => Effect.promise(() => client.session.prompt({ sessionID, text }))
        const wait = ({ id }: { readonly id: string }) => Effect.promise(() => client.experimental.session.wait({ sessionID: id }))
        const parents = yield* Effect.all([start("PARENT AWAITS"), start("PARENT WAITS")])
        const roots = yield* Effect.all([start("OPEN AWAITS"), start("OPEN WAITS")])
        const later = yield* start("LATER AWAITS")
        const idle = yield* start("IDLE WAITS")
        yield* Effect.forEach([...roots, later, idle], wait)
        const kids = yield* Effect.forEach(parents, ({ id, mark }) => Effect.map(waitingChild(id), (child) => ({ id: child, mark: mark.replace("PARENT", "KID") })))
        // Asked another thing since: one is idle after it, the other's turn is cut in it.
        yield* prompt(idle.id, "Now something else")
        yield* wait(idle)
        yield* Effect.forEach(["CUT AWAITS:", "CUT WAITS:", later.mark], hold)
        const cut = yield* Effect.all([start("CUT AWAITS"), start("CUT WAITS")])
        const asked = (mark: string, holds: string) => Effect.sync(() => taken.filter(({ body }) => body.includes(mark) && body.includes(holds) && !body.includes("You name conversations")))
        for (const { mark } of cut) yield* until(asked(mark, "call_kept"), (all) => all.length > 0, "the cut turn did not go on", 60_000)
        yield* prompt(later.id, "Now something else")
        yield* until(asked(later.mark, "something else"), (all) => all.length > 0, "the later turn did not start", 30_000)

        yield* Effect.forEach([...roots, ...kids], ({ mark }) => hold(mark))
        const before = yield* Clock.currentTimeMillis
        const since = (mark: string) => Effect.sync(() => taken.filter((each) => each.at > before).map((each) => readable(each.body)).filter((each) => each.includes(mark) && !each.includes("PARENT ") && !each.includes("You name conversations")))
        const told = (mark: string) => Effect.map(since(mark), (all) => all.map((text) => [count(text, LOST), count(text, NOTICE)]))
        process.kill(yield* pidOf(service), "SIGKILL")
        expect(yield* opencode("service", "start")).toMatchObject({ code: 0 })
        const [, woken] = roots
        const [, resumed] = cut
        // The model still answers a turn's first request as all that is owed comes: that turn has no other to read it in.
        yield* Effect.forEach(
          [...roots, ...cut, later, ...kids],
          ({ id, mark }) =>
            Effect.gen(function* () {
              yield* until(since(mark), (all) => all.length > 0, `${mark} had no turn`, 60_000)
              yield* lettered(id)
              if (id === woken.id || id === resumed.id) yield* notify(id, `${mark} the sign-in expired`)
              yield* Effect.forEach(Option.toArray(Option.fromUndefinedOr(holds.get(mark))), (latch) => Deferred.succeed(latch, void 0))
            }),
          { concurrency: "unbounded" },
        )
        yield* Effect.forEach([...roots, ...cut, later, idle], ({ id }) => over(id))
        yield* Effect.forEach(parents, ({ id }) => ended(id).pipe(Effect.andThen(wait({ id }))))
        // No letter is owed by then, and what one left unread would give comes as the turn ends: the wait is for that turn too.
        yield* Effect.forEach([...roots, ...cut, later, idle], wait)

        const turns = Object.fromEntries(yield* Effect.forEach([...roots, ...cut, later, ...kids], ({ mark }) => Effect.map(told(mark), (requests) => [mark, requests] as const)))
        // The host tells a cut session no shell of a call before its newest answer: there the letter alone tells both.
        // A host that lists no notices leaves the letter to wait whether one comes: a cut call's then has a turn more, as before.
        const waited = (turn: [number, number]) => Array.from({ length: Number(!says) }, () => turn)
        expect(turns).toEqual({ "OPEN AWAITS:": [[1, 1]], "OPEN WAITS:": [[1, 1]], "CUT AWAITS:": [...waited([0, 1]), [1, 1]], "CUT WAITS:": [[1, 1]], "LATER AWAITS:": [[1, 0]], "KID AWAITS:": [...waited([0, 0]), [1, 0]], "KID WAITS:": [[1, 1]] })
        expect((yield* since(idle.mark)).length).toBe(Number(!says))
        for (const { id, mark } of [woken, resumed]) {
          expect((yield* since(mark)).map((text) => count(text, NOTE))).toEqual([0])
          yield* prompt(id, "Go on")
          yield* wait({ id })
          expect((yield* since(mark)).map((text) => count(text, NOTE))).toEqual([0, 1])
        }
      }),
    hangGuard("fork-session"),
  )
})
