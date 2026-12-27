// @reads cmd/* cmd/kernel/fixtures/held-call
// The law of a handle in a cell that runs on past its turn: every method of it answers, whether the cell made it before
// or after its turn ended, and a later cell can use one an ended cell made. One table of cells, each engine a column. The
// fork runs from source on a scripted model (cell-world.ts), and each cell's end tells its session the last line's output.
import { describe } from "bun:test"
import { Deferred, Effect, Option } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { expect, it } from "effect-bun-test"
import { kernel, readable, say, toJson, until, world } from "./cell-world.ts"
import { hangGuard } from "./hang-guard.ts"
import { matchingInput } from "./read-path.ts"
import { listen, Platform } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"

const WAIT_MS = 2_000
/** Outlasts the bound: the turn ends in this line. */
const PAST = 'await tools.shell({ command: "sleep 4", description: "Past the turn" })'
/** The mark is made by the shell, so no cell's text holds it. */
const PRINTS = 'await tools.shell({ command: "sleep 3; echo OUT-$((40+2))", description: "Prints", background: true })'
const SLEEPS = 'await tools.shell({ command: "sleep 90", description: "Sleeps", background: true })'
const USED = "const early = (await h.refresh()).state\nawait h.wait(20000)\nawait h.read({ offset: 0 })\nconsole.log(['end', early, h.state, h.exitCode, h.output.trim()].join(':'))"

/** A case: its cell, the cell its session runs once that one's end is told, and what the last of them prints. */
interface Case {
  readonly cell: (pages: string) => string
  readonly later: Option.Option<string>
  readonly prints: string
}
const once = (cell: Case["cell"], prints: string): Case => ({ cell, later: Option.none(), prints })
const CASES = {
  "a shell's, made after the turn: refresh, wait, read": once(() => [PAST, "const h = " + PRINTS, USED].join("\n"), "end:running:exited:0:OUT-42"),
  "a shell's, made after the turn: stop and kill": once(
    () => [PAST, "const h = " + SLEEPS, "const k = " + SLEEPS, "await h.stop()", "await k.kill()", "await h.wait(20000)", "await k.wait(20000)", "console.log(['end', h.state, k.state].join(':'))"].join("\n"),
    "end:killed:killed",
  ),
  "a shell's, made in the turn and used after it": once(
    () => ["const h = " + PRINTS.replace("sleep 3", "sleep 9"), PAST, USED].join("\n"),
    "end:running:exited:0:OUT-42",
  ),
  // The save at the turn's end rebuilds the handle: its rebuilding is no look, so the first `refresh` after it is not a second.
  "a subagent's, made after the turn: refresh, read, stop": once(
    () =>
      [
        PAST,
        'const h = await tools.subagent({ agent: "general", description: "Kid task", prompt: "KID: wait", background: true })',
        "const early = (await h.refresh()).state",
        "await h.read()",
        "await h.stop()",
        "console.log(['end', early, h.state].join(':'))",
      ].join("\n"),
    "end:running:stopped",
  ),
  "a call's, made after the turn: refresh, wait, stop": once(
    (pages) =>
      [
        PAST,
        "const h = await tools.held_call({ page: " + toJson(pages + "/slow") + " }).handle",
        "const k = await tools.held_call({ page: " + toJson(pages + "/never") + " }).handle",
        "const early = (await h.refresh()).state",
        "await fetch(" + toJson(pages + "/open") + ")",
        "await h.wait(20000)",
        "await k.stop()",
        "console.log(['end', early, h.state, k.state].join(':'))",
      ].join("\n"),
    "end:running:done:stopped",
  ),
  "a shell's, made by a cell that has ended": {
    cell: () => [PAST, "const h = " + PRINTS, "console.log(['made', h.state].join(':'))"].join("\n"),
    later: Option.some("await h.wait(20000)\nawait h.refresh()\nawait h.read({ offset: 0 })\nconsole.log(['end', h.state, h.exitCode, h.output.trim()].join(':'))"),
    prints: "end:exited:0:OUT-42",
  },
} satisfies Readonly<Record<string, Case>>
const NAMES = Object.keys(CASES)
const mark = (name: string) => "CASE-" + NAMES.indexOf(name) + "."

/** The scripted model: each case's session runs its cell, then its later one when asked; the subagent never answers its turn. */
const answer = (pages: string) => (body: string) => {
  if (body.includes("You name conversations")) return say("Title")
  for (const [name, each] of Object.entries(CASES)) {
    if (!body.includes(mark(name))) continue
    if (!body.includes("call_cell")) return kernel("call_cell", each.cell(pages))
    if (body.includes("LATER") && !body.includes("call_later")) return Option.match(each.later, { onNone: () => say("Noted."), onSome: (code) => kernel("call_later", code) })
    return say("Noted.")
  }
  if (body.includes("KID: wait") && !body.includes("call_kid")) return kernel("call_kid", 'await tools.shell({ command: "sleep 90", description: "Kid sleeps" })')
  return say("Noted.")
}

/** Pages for a cell's fetch: `/slow` answers once `/open` is asked for, `/never` once the test is over (its server's stop waits for it). */
const pages = Effect.gen(function* () {
  const [open, over] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
  const answers = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.url.endsWith("/open")) yield* Deferred.succeed(open, void 0)
    if (request.url.endsWith("/never")) yield* Deferred.await(over)
    yield* Deferred.await(open)
    return HttpServerResponse.text("page")
  })
  return yield* Effect.acquireRelease(listen(0, answers), (listener) => Effect.andThen(Effect.andThen(Deferred.succeed(open, void 0), Deferred.succeed(over, void 0)), listener.stop))
})

describe.skipIf(!forkRuns)("a handle in a cell that runs on past its turn", () => {
  const kept = keptScratch(forkRuns, "cell-handles-")
  for (const engine of ["bun", "psychoscript"] as const)
    it.scopedLive.layer(Platform)(
      "law (" + engine + "): each method of a handle answers, and the cell's end has its last line's output",
      () =>
        Effect.gen(function* () {
          const base = "http://127.0.0.1:" + (yield* pages).port
          const { work, client, taken } = yield* world(kept.dir(engine), { answer: answer(base), kernel: { engine, waitMs: WAIT_MS }, plugins: [matchingInput("cmd/kernel/fixtures/held-call")] })
          const told = (name: string) =>
            Effect.sync(() => readable(taken.filter((each) => each.body.includes(mark(name)) && !each.body.includes("You name conversations")).at(-1)?.body ?? ""))
          const run = ([name, each]: readonly [string, Case]) =>
            Effect.gen(function* () {
              const session = yield* Effect.promise(() => client.session.create({ location: { directory: work }, title: "Handles" }))
              yield* Effect.promise(() => client.session.prompt({ sessionID: session.id, text: mark(name) + " run the cell" }))
              yield* until(told(name), (text) => text.includes("[still running: cont_"), name + ": the cell did not run on past its turn", 60_000)
              const ends = (text: string) => /CellEnded|\bend:/.test(text.slice(text.indexOf("[still running: cont_")))
              // Not told in time: the comparison below then shows what its session read last, beside every other case.
              const settledIn = (done: (text: string) => boolean, ms: number) => Effect.catchDefect(until(told(name), done, "", ms), () => Effect.void)
              if (Option.isSome(each.later)) {
                yield* until(told(name), (text) => text.includes("made:running"), name + ": the first cell's end was not told", 30_000)
                yield* Effect.promise(() => client.session.prompt({ sessionID: session.id, text: "LATER: use it" }))
                yield* settledIn((text) => text.includes("call_later") && ends(text), 30_000)
              } else yield* settledIn(ends, 45_000)
              const text = yield* told(name)
              return [name, Option.getOrElse(Option.fromNullishOr(/\bend:[\w:-]+|CellEnded[^\n"]*/.exec(text)?.[0]), () => text.slice(text.indexOf("[still running: cont_")).slice(0, 1_500))] as const
            })
          const seen = yield* Effect.forEach(Object.entries(CASES), run, { concurrency: NAMES.length })
          expect(Object.fromEntries(seen)).toEqual(Object.fromEntries(Object.entries(CASES).map(([name, each]) => [name, each.prints])))
        }),
      hangGuard("fork-session"),
    )
})
