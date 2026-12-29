// @reads cmd/*
// The law of a plugins reload under a cell that runs on past its turn and waits on a shell: the session is told the end
// of that shell and of every other it runs beside it once, its exit and its output, by the lost cell's letter or by the
// host's own notice, and the letter says which. (A turn that starts before that end: tests/lost-cell-next-turn.test.ts.) The reload comes while another session's turn runs, which keeps the old
// plugins until it ends, or with no turn running. Each shell ends when the test opens its gate, a named pipe it reads.
// One table of cells, each engine a column, one reload for them all. The fork runs from source on a scripted model
// (cell-world.ts); the model of it is mods/wake/ShellEndTold.tla. (A server that goes is tests/shell-restart.test.ts, a
// killed worker tests/cell-worker-killed.test.ts.)
import { describe } from "bun:test"
import { Deferred, Effect, FileSystem } from "effect"
import { expect, it } from "effect-bun-test"
import { kernel, readable, say, toJson, until, world } from "./cell-world.ts"
import { hangGuard } from "./hang-guard.ts"
import { Platform } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"

const WAIT_MS = 2_000
/** Outlasts the bound: the turn ends in this line. */
const PAST = 'await tools.shell({ command: "sleep 4", description: "Past the turn" })'
/** The session whose turn runs through the reload: its model answers when the test lets it. */
const BUSY = "BUSY."
/** Shell `n`, once its gate opens: prints OUT-(400 + n) and exits 100 + n. The shell makes the mark, so no cell's text holds it. */
const shell = (n: number, background: boolean) =>
  "await tools.shell({ command: " + toJson(`mkfifo gate-${n}; : < gate-${n}; echo OUT-$((400+${n})); touch over-${n}; exit $((100+${n}))`) + ', description: "Ends", background: ' + background + " })"
/** Says that the line before its wait ran. */
const MARK = (n: number) => `await tools.shell({ command: "echo at >> at-${n}", description: "Mark" })`
const WAIT = "await h.wait()"
const AFTER = "console.log('after')"

/** When a shell beside the awaited one ends: before the reload, as it runs, or once the awaited one ended after it. */
type When = "before" | "during" | "after"
interface Beside {
  readonly shell: number
  readonly ends: When
}
/** A case: the cells its session runs, one after another in one turn, the shells they wait on, whether the host's notice tells those, and the shells beside them. */
interface Case {
  readonly cells: ReadonlyArray<string>
  readonly shells: ReadonlyArray<number>
  readonly noticed: boolean
  readonly beside: ReadonlyArray<Beside>
}
const made = (n: number) => [PAST, "const h = " + shell(n, true), MARK(n), WAIT, AFTER].join("\n")
/** A cell that awaits shell `n` directly, the shells `n + 1` and on beside it, each ending as `ends` says. */
const direct = (n: number, ends: ReadonlyArray<When>): Case => ({
  cells: [[PAST, ...ends.map((_, at) => shell(n + 1 + at, true)), MARK(n), shell(n, false), AFTER].join("\n")],
  shells: [n],
  noticed: false,
  beside: ends.map((each, at) => ({ shell: n + 1 + at, ends: each })),
})
const CASES = {
  "h.wait() on a shell made after the turn": { cells: [made(1)], shells: [1], noticed: true, beside: [] },
  "h.wait() on a shell made in the turn": { cells: [["const h = " + shell(2, true), PAST, MARK(2), WAIT, AFTER].join("\n")], shells: [2], noticed: true, beside: [] },
  "two cells, each on its own shell": { cells: [made(3), made(4).replaceAll("h.wait", "k.wait").replace("const h", "const k")], shells: [3, 4], noticed: true, beside: [] },
  "a shell awaited directly": direct(5, []),
  "one beside it that ends before": direct(10, ["before"]),
  "one beside it that ends during": direct(20, ["during"]),
  "one beside it that ends after": direct(30, ["after"]),
  "two beside it": direct(40, ["during", "after"]),
  "three beside it": direct(50, ["before", "during", "after"]),
  "h.wait() with three beside it": {
    cells: [[PAST, shell(61, true), shell(62, true), shell(63, true), "const h = " + shell(60, true), MARK(60), WAIT, AFTER].join("\n")],
    shells: [60],
    noticed: true,
    beside: [{ shell: 61, ends: "before" }, { shell: 62, ends: "during" }, { shell: 63, ends: "after" }],
  },
} satisfies Readonly<Record<string, Case>>
const CASED: ReadonlyArray<readonly [string, Case]> = Object.entries(CASES)
const mark = (name: string) => "CASE-" + CASED.findIndex(([each]) => each === name) + "."
const AWAITED = CASED.flatMap(([, { shells }]) => shells)
const besideThat = (when: When) => CASED.flatMap(([, { beside }]) => beside.filter(({ ends }) => ends === when).map((each) => each.shell))
/**
 * The reload, by whether another session's turn runs through it, and by when the awaited shells end: at once, while the
 * new plugins load (`window`: whichever of the two kernels' ways is first tells it), or once each cell is lost. With no
 * turn running, the host stops a command it runs in the foreground as its plugins go.
 */
const RELOADS = [
  { when: "a turn runs, the awaited shells end once their cells are lost", busy: [BUSY], window: false, foreground: { end: 1, stopped: 0 } },
  { when: "a turn runs, the awaited shells end as the new plugins load", busy: [BUSY], window: true, foreground: { end: 1, stopped: 0 } },
  { when: "no turn runs", busy: [], window: false, foreground: { end: 0, stopped: 1 } },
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
  for (const engine of ["bun", "psychoscript"] as const) for (const [at, { when, busy, window, foreground }] of RELOADS.entries())
    it.scopedLive.layer(Platform)(
      "law (" + engine + ", " + when + "): each session is told each shell's end once, and no letter says otherwise",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const turn = yield* Deferred.make<void>()
          yield* Effect.addFinalizer(() => Deferred.succeed(turn, void 0))
          const { work, client, taken, over, ended } = yield* world(kept.dir(engine + at), { answer, waits: (body) => Effect.when(Deferred.await(turn), Effect.sync(() => body.includes(BUSY))), kernel: { engine, waitMs: WAIT_MS } })
          const told = (name: string) =>
            Effect.sync(() => readable(taken.filter((each) => each.body.includes(mark(name)) && !each.body.includes("You name conversations")).at(-1)?.body ?? ""))
          const seen = Effect.map(Effect.forEach(CASED, ([name]) => told(name)), (texts) => texts.join("\n"))
          const allTold = (numbers: ReadonlyArray<number>, label: string) => until(seen, (text) => numbers.every((n) => text.includes("OUT-" + (400 + n))), label, 45_000)
          const there = (names: ReadonlyArray<string>, label: string) => until(Effect.orDie(Effect.forEach(names, (name) => fs.exists(work + "/" + name))), (all) => all.every(Boolean), label, 60_000)
          // Read and write, held open: neither side waits for the other, and the shell reads whenever it gets there.
          const open = (numbers: ReadonlyArray<number>) => Effect.forEach(numbers, (n) => fs.open(work + "/gate-" + n, { flag: "r+" }), { discard: true })

          const sessions = yield* Effect.forEach(CASED, ([name]) => Effect.promise(() => client.session.create({ location: { directory: work }, title: name })), { concurrency: CASED.length })
          const prompt = (text: string) => Effect.forEach(CASED, ([name], at) => Effect.promise(() => client.session.prompt({ sessionID: sessions[at]?.id ?? "", text: mark(name) + text })), { concurrency: CASED.length })
          yield* prompt(" run the cells")
          yield* there([...AWAITED.flatMap((n) => ["at-" + n, "gate-" + n]), ...CASED.flatMap(([, { beside }]) => beside.map((each) => "gate-" + each.shell))], "a cell never reached its wait")
          const others = yield* Effect.forEach(busy, (text) =>
            Effect.gen(function* () {
              const other = yield* Effect.promise(() => client.session.create({ location: { directory: work }, title: "Busy" }))
              yield* Effect.promise(() => client.session.prompt({ sessionID: other.id, text }))
              yield* until(Effect.sync(() => taken.some(({ body }) => body.includes(text) && !body.includes("You name conversations"))), Boolean, "the other turn never began", 30_000)
              return other.id
            }),
          )
          yield* open(besideThat("before"))
          yield* allTold(besideThat("before"), "a shell that ended before the reload was not told")
          yield* Effect.all([Effect.promise(() => client.location.reload()), open(besideThat("during"))], { concurrency: 2 })
          if (!window) yield* Effect.forEach(sessions, ({ id }) => ended(id), { concurrency: CASED.length })
          yield* open(AWAITED)
          const run = CASED.flatMap(([, { shells, noticed }]) => shells.filter(() => noticed || foreground.end === 1))
          yield* there(run.map((n) => "over-" + n), "an awaited shell never ended")
          // Its notice starts a turn while the letter still leaves the host its time to tell the awaited shell's end.
          yield* open(besideThat("after"))
          // Not told in time: the comparison below then shows what each session read.
          yield* Effect.catchDefect(allTold([...run, ...besideThat("during"), ...besideThat("after")], ""), () => Effect.void)
          // The old plugins go now. What is owed after that has gone too, then the turn that takes what waited.
          yield* Deferred.succeed(turn, void 0)
          yield* Effect.forEach(others, (sessionID) => Effect.promise(() => client.experimental.session.wait({ sessionID })))
          const allOver = Effect.forEach(sessions, ({ id }) => over(id), { concurrency: CASED.length, discard: true })
          yield* allOver
          yield* prompt(" any news?")
          yield* until(Effect.forEach(CASED, ([name]) => told(name)), (texts) => texts.every((text) => text.includes("any news?")), "a prompt never ran", 30_000)
          yield* allOver

          const texts = yield* Effect.forEach(CASED, ([name]) => told(name))
          const heard = CASED.map(([name, { shells, noticed, beside }], at) => {
            const text = texts[at] ?? ""
            const told = (n: number) => [count(text, "OUT-" + (400 + n)), count(text, "exited " + (100 + n)) + count(text, '"exitCode":' + (100 + n))]
            /** The cells whose letter carries what the shell answered: only in the window, and then no notice does. */
            const answered = count(text, "could not be stored")
            return {
              name,
              cells: count(text, "its server went") + answered,
              answered: Number(!window) * answered,
              ends: shells.map(told),
              beside: beside.map((each) => told(each.shell)),
              stopped: count(text, "the shell was ended by SIGTERM"),
              notices: count(text, '<background-result kind="shell"') + Number(noticed) * answered,
              promised: count(text, "the shell's own notice tells its end"),
              denied: count(text, "no further notice"),
            }
          })
          expect(heard).toEqual(
            CASED.map(([name, { cells, shells, noticed, beside }]) => {
              const all = { name, cells: cells.length, answered: 0, beside: beside.map(() => [1, 1]), promised: 0, denied: 0 }
              if (noticed) return { ...all, ends: shells.map(() => [1, 1]), stopped: 0, notices: shells.length + beside.length }
              return { ...all, ends: shells.map(() => [foreground.end, foreground.end]), stopped: foreground.stopped, notices: beside.length }
            }),
          )
        }),
      hangGuard("fork-session"),
    )
})
