// @reads cmd/*
// The law of a plugins reload under a cell that runs on past its turn and waits on a shell: the session is told that
// shell's end once, its exit and its output, by the lost cell's letter or by the host's own notice, and the letter says
// which. The reload comes while another session's turn runs, which keeps the old plugins until it ends, or with no turn
// running. One table of cells, each engine a column, one reload for them all. The fork runs from source on a scripted
// model (cell-world.ts). (A server that goes is tests/shell-restart.test.ts, a killed worker tests/cell-worker-killed.test.ts.)
import { describe } from "bun:test"
import { Deferred, Effect, FileSystem } from "effect"
import { expect, it } from "effect-bun-test"
import { kernel, never, readable, say, toJson, until, world } from "./cell-world.ts"
import { hangGuard } from "./hang-guard.ts"
import { Platform } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"

const WAIT_MS = 2_000
/** Outlasts the bound: the turn ends in this line. */
const PAST = 'await tools.shell({ command: "sleep 4", description: "Past the turn" })'
/** How long each shell runs: past the reload, and past the time its letter leaves the host (`NOTICE_MS`). */
const RUNS_S = 28
/** The session whose turn runs through the reload: its model answers when the test lets it. */
const BUSY = "BUSY."
/** Shell `n`: prints OUT-4n and exits 5n. The shell makes the mark, so no cell's text holds it. */
const shell = (n: number, background: boolean) =>
  "await tools.shell({ command: " + toJson(`sleep ${RUNS_S}; echo OUT-$((40+${n})); exit 5${n}`) + ', description: "Ends", background: ' + background + " })"
/** Says that the line before its wait ran. */
const MARK = (n: number) => `await tools.shell({ command: "echo at >> at-${n}", description: "Mark" })`
const WAIT = "await h.wait()"
const AFTER = "console.log('after')"

/** A case: the cells its session runs, one after another in one turn, the shells they wait on, and whether the host's notice tells those. */
interface Case {
  readonly cells: ReadonlyArray<string>
  readonly shells: ReadonlyArray<number>
  readonly noticed: boolean
}
const made = (n: number) => [PAST, "const h = " + shell(n, true), MARK(n), WAIT, AFTER].join("\n")
const CASES = {
  "h.wait() on a shell made after the turn": { cells: [made(1)], shells: [1], noticed: true },
  "h.wait() on a shell made in the turn": { cells: [["const h = " + shell(2, true), PAST, MARK(2), WAIT, AFTER].join("\n")], shells: [2], noticed: true },
  "two cells, each on its own shell": { cells: [made(3), made(4).replaceAll("h.wait", "k.wait").replace("const h", "const k")], shells: [3, 4], noticed: true },
  "a shell awaited directly": { cells: [[PAST, MARK(5), shell(5, false), AFTER].join("\n")], shells: [5], noticed: false },
} satisfies Readonly<Record<string, Case>>
const CASED: ReadonlyArray<readonly [string, Case]> = Object.entries(CASES)
const mark = (name: string) => "CASE-" + CASED.findIndex(([each]) => each === name) + "."
/** The reload, by whether another session's turn runs through it; the host stops a command it runs in the foreground as its plugins go. */
const RELOADS = [
  { when: "a turn runs", busy: [BUSY], foreground: { end: 1, stopped: 0 } },
  { when: "no turn runs", busy: [], foreground: { end: 0, stopped: 1 } },
]
const count = (text: string, what: string) => text.split(what).length - 1

const answer = (body: string) => {
  if (body.includes("You name conversations")) return say("Title")
  for (const [name, { cells }] of CASED) {
    if (!body.includes(mark(name))) continue
    const next = cells.findIndex((_, at) => !body.includes("call_cell" + at))
    for (const code of cells.slice(next, next + 1)) if (next >= 0) return kernel("call_cell" + next, code)
  }
  return say("Noted.")
}

describe.skipIf(!forkRuns)("the plugins reload while cells past their turn wait on shells", () => {
  const kept = keptScratch(forkRuns, "cell-reload-")
  for (const engine of ["bun", "psychoscript"] as const) for (const { when, busy, foreground } of RELOADS)
    it.scopedLive.layer(Platform)(
      "law (" + engine + ", " + when + "): each session is told each shell's end once, and no letter says otherwise",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const turn = yield* Deferred.make<void>()
          yield* Effect.addFinalizer(() => Deferred.succeed(turn, void 0))
          const { work, client, taken } = yield* world(kept.dir(engine + busy.length), { answer, waits: (body) => Effect.when(Deferred.await(turn), Effect.sync(() => body.includes(BUSY))), kernel: { engine, waitMs: WAIT_MS } })
          const told = (name: string) =>
            Effect.sync(() => readable(taken.filter((each) => each.body.includes(mark(name)) && !each.body.includes("You name conversations")).at(-1)?.body ?? ""))
          const sessions = yield* Effect.forEach(CASED, ([name]) => Effect.promise(() => client.session.create({ location: { directory: work }, title: name })), { concurrency: CASED.length })
          const prompt = (text: string) => Effect.forEach(CASED, ([name], at) => Effect.promise(() => client.session.prompt({ sessionID: sessions[at]?.id ?? "", text: mark(name) + text })), { concurrency: CASED.length })
          yield* prompt(" run the cells")
          const due = CASED.flatMap(([, { shells, noticed }]) => shells.filter(() => noticed || foreground.end === 1))
          const numbers = CASED.flatMap(([, { shells }]) => shells)
          yield* until(Effect.orDie(Effect.forEach(numbers, (n) => fs.exists(work + "/at-" + n))), (all) => all.every(Boolean), "a cell never reached its wait", 60_000)
          const seen = Effect.map(Effect.forEach(CASED, ([name]) => told(name)), (texts) => texts.join("\n"))
          for (const text of busy) {
            const other = yield* Effect.promise(() => client.session.create({ location: { directory: work }, title: "Busy" }))
            yield* Effect.promise(() => client.session.prompt({ sessionID: other.id, text }))
            yield* until(Effect.sync(() => taken.some(({ body }) => body.includes(text) && !body.includes("You name conversations"))), Boolean, "the other turn never began", 30_000)
          }
          // Each wait is on its way once its cell's line before it ran.
          yield* never(seen, (text) => text.includes("OUT-4"), "a shell ended before the reload", 1_500)
          yield* Effect.promise(() => client.location.reload())
          yield* Effect.catchDefect(until(seen, (text) => due.every((n) => text.includes("OUT-4" + n)), "", (RUNS_S + 15) * 1_000), () => Effect.void)
          // The old plugins go now; then time for an end told twice, and the turn that takes what waited.
          yield* Deferred.succeed(turn, void 0)
          yield* never(seen, (text) => numbers.some((n) => count(text, "OUT-4" + n) > 1), "a shell's end was told twice", 8_000)
          yield* prompt(" any news?")
          yield* Effect.forEach(CASED, ([name]) => until(told(name), (text) => text.includes("any news?"), name + ": the prompt never ran", 30_000), { concurrency: CASED.length })
          const texts = yield* Effect.forEach(CASED, ([name]) => told(name))
          const heard = CASED.map(([name, { shells }], at) => {
            const text = texts[at] ?? ""
            return {
              name,
              lost: count(text, "its server went"),
              ends: shells.map((n) => [count(text, "OUT-4" + n), count(text, "exited 5" + n)]),
              stopped: count(text, "the shell was ended by SIGTERM"),
              notices: count(text, '<background-result kind="shell"'),
              promised: count(text, "the shell's own notice tells its end"),
              denied: count(text, "no further notice"),
            }
          })
          expect(heard).toEqual(
            CASED.map(([name, { cells, shells, noticed }]) => {
              const all = { name, lost: cells.length, promised: 0, denied: 0 }
              if (noticed) return { ...all, ends: shells.map(() => [1, 1]), stopped: 0, notices: shells.length }
              return { ...all, ends: shells.map(() => [foreground.end, foreground.end]), stopped: foreground.stopped, notices: 0 }
            }),
          )
        }),
      hangGuard("fork-session"),
    )
})
