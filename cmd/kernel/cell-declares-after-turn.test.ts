// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports run the psychoscript worker
// The law of what a cell declares once its turn has ended (mods/kernel/CELL-OUTLIVES-TURN.md (c)): it reads as it does
// in a cell whose turn ends after it, and the session's next cell finds it as the cell left it. One table of cells, run
// on a real worker of each engine through the kernel tool. A slow call ends the turn, and answers when the test says so.
import { describe, expect } from "bun:test"
import { Deferred, Effect, Formatter, Option, Schedule, Schema } from "effect"
import { it } from "effect-bun-test"
import type { Json } from "@dotfiles/opencode-kernel/frame"
import { type Listed, type Registry, standInRegistry, start } from "./host.fixture.ts"

/** The waiting bound of the kernel whose cells outlast their turn: the slow call outlasts it, a worker's start (which it counts) does not. */
const WAIT_MS = 1_000
const ENGINES = ["bun", "psychoscript"] as const

/** A line that prints the values of `names`, marked so that no cell's own text reads as its output. */
const shows = (...names: ReadonlyArray<string>) => "console.log('<<' + [" + names.join(", ") + "].map(String).join(' ') + '>>')"
/** What such lines printed in `text`, in order. */
const shownIn = (text: string) => [...text.matchAll(/<<([^'">]*)>>/g)].map(([, said]) => said).join(" | ")

/** A cell in two, its turn ending between `before` and `after`: what `after` prints, and what the session's next cell then does. */
interface Case {
  /** A cell its session ran first. */
  readonly earlier?: string
  readonly before?: string
  readonly after: string
  readonly prints: string
  readonly next: string
  readonly keeps: string
}
const CASES = {
  "a let without a value": { after: "let h; " + shows("h"), prints: "undefined", next: shows("h"), keeps: "undefined" },
  "a let with a type and no value": { after: "let h: {\n  a: number\n} | undefined\nlet k!: string\n" + shows("h", "k"), prints: "undefined undefined", next: shows("h", "k"), keeps: "undefined undefined" },
  "a let without a value, no semicolon before a bracket": { after: "let h\n[1].forEach((n) => { h = n })\n" + shows("h"), prints: "1", next: shows("h"), keeps: "1" },
  "two in one let, the first without a value": { after: "let a, b = 1; " + shows("a", "b"), prints: "undefined 1", next: shows("a", "b"), keeps: "undefined 1" },
  "a var without a value": { after: "var v; " + shows("v"), prints: "undefined", next: shows("v"), keeps: "undefined" },
  "a let set in the branch taken": { after: "let h; if (true) { h = 'set' } else { h = 'other' }; " + shows("h"), prints: "set", next: shows("h"), keeps: "set" },
  "a let set in the branch not taken": { after: "let h; if (false) { h = 'set' }; " + shows("h"), prints: "undefined", next: shows("h"), keeps: "undefined" },
  "a destructuring with a default": {
    after: "const { x = 1, y, ...rest } = { z: 3 }; let [p = 2, q] = []; " + shows("x", "y", "rest.z", "p", "q"),
    prints: "1 undefined 3 2 undefined",
    next: shows("x", "y", "rest.z", "p", "q"),
    keeps: "1 undefined 3 2 undefined",
  },
  "a const": { after: "const c = 4; " + shows("c"), prints: "4", next: shows("c"), keeps: "4" },
  "a function and a class": {
    after: "function twice(n) { return n * 2 }\nclass Point { x = 3 }\n" + shows("twice(new Point().x)"),
    prints: "6",
    next: shows("twice(new Point().x + 1)"),
    keeps: "8",
  },
  "one declared before the turn's end, set after it": { before: "let n = 1; let m", after: "n = n + 1; " + shows("n", "m") + "; m = 'late'", prints: "2 undefined", next: shows("n", "m"), keeps: "2 late" },
  "a let without a value, set by its cell's last line": { after: "let h; " + shows("h") + "; h = 'end'", prints: "undefined", next: shows("h"), keeps: "end" },
  "a let without a value, of a name an earlier cell set": { earlier: "let h = 'old'", after: "let h; " + shows("h"), prints: "undefined", next: shows("h"), keeps: "undefined" },
} satisfies Readonly<Record<string, Case>>

/** Each case's three cells, each in its own session: with no await, with one its turn outlasts, and with one that outlasts it. */
const FORMS = ["noAwait", "inTurn", "pastTurn"] as const
const sessionOf = (form: (typeof FORMS)[number], at: number) => "ses_" + form + at
const SESSIONS = Object.fromEntries(FORMS.flatMap((form) => Object.keys(CASES).map((_, at) => [sessionOf(form, at), {}])))

interface Settled { readonly id: string; readonly outcome: string; readonly value?: Json }

/** A kernel of `engine`: `turnEndsIn` runs a cell past its turn and answers what its end told, `inTurn` one that ends in it. */
const kernelOf = (engine: (typeof ENGINES)[number]) =>
  Effect.gen(function* () {
    const inner = yield* standInRegistry
    const own: { readonly settle: (ask: Settled) => Effect.Effect<unknown> } = Object.assign({}, inner.client)
    const settles: Array<Settled> = []
    const registry: Registry = {
      readings: inner.readings,
      client: Object.assign({}, inner.client, { settle: (ask: Settled) => Effect.andThen(Effect.sync(() => void settles.push(ask)), own.settle(ask)) }),
    }
    const gate = { now: yield* Deferred.make<void>() }
    const slow: Listed = { id: "slow", description: "slow", input: Schema.Struct({}), execute: () => Effect.as(Deferred.await(gate.now), { content: "done" }) }
    // A cell that ends in its turn has the bound a session's has: only the others are to outlast theirs.
    const whole = yield* start({ engine }, { others: SESSIONS })
    const bounded = yield* start({ engine, waitMs: WAIT_MS }, { registry, tools: [slow], others: SESSIONS })
    const readOf = (kernel: typeof whole) => (code: string, session: string) => Effect.catch(kernel.call(code, { session }), (error) => Effect.succeed(error.message))
    const [inTurn, inBound] = [readOf(whole), readOf(bounded)]
    const turnEndsIn = (code: string, session: string) =>
      Effect.gen(function* () {
        gate.now = yield* Deferred.make<void>()
        const answer = yield* inBound(code, session)
        const cell = Option.map(Option.fromNullishOr(/cont_\w+/.exec(answer)), ([id]) => id)
        if (Option.isNone(cell)) return "its turn did not end first: " + answer
        yield* Deferred.succeed(gate.now, void 0)
        const ended = yield* Effect.sync(() => settles.filter((each) => each.id === cell.value)).pipe(
          Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (found) => found.length > 0, times: 250 }),
        )
        return Formatter.formatJson(ended)
      })
    return { inTurn, inBound, turnEndsIn }
  })

/** What `text` shows: its printed values, or itself when it printed none, so a failure names its cause. */
const saidIn = (text: string) => Option.getOrElse(Option.liftPredicate(shownIn(text), (said) => said !== ""), () => text)

describe.each(ENGINES)("what a cell declares after its turn's end (%s)", (engine) => {
  it.scopedLive("law: it reads as in a cell whose turn ends after it, and the next cell finds it as it was left", () =>
    Effect.gen(function* () {
      const { inTurn, inBound, turnEndsIn } = yield* kernelOf(engine)
      const linesOf = (each: Case, middle: ReadonlyArray<string>) => [...Option.toArray(Option.fromUndefinedOr(each.before)), ...middle, each.after].join("\n")
      const ran = yield* Effect.forEach(Object.entries(CASES), ([name, each]: readonly [string, Case], at) =>
        Effect.gen(function* () {
          const seen = (form: (typeof FORMS)[number], beside: typeof inTurn, run: (session: string) => Effect.Effect<string>) =>
            Effect.gen(function* () {
              const session = sessionOf(form, at)
              yield* Effect.forEach(Option.toArray(Option.fromUndefinedOr(each.earlier)), (code) => beside(code, session))
              return { prints: saidIn(yield* run(session)), keeps: saidIn(yield* beside(each.next, session)) }
            })
          return [
            name,
            yield* Effect.all({
              noAwait: seen("noAwait", inTurn, (session) => inTurn(linesOf(each, []), session)),
              inTurn: seen("inTurn", inTurn, (session) => inTurn(linesOf(each, ["await 0"]), session)),
              pastTurn: seen("pastTurn", inBound, (session) => turnEndsIn(linesOf(each, ["await tools.slow({})"]), session)),
            }, { concurrency: "unbounded" }),
          ] as const
        }),
      )
      const all = Object.entries(CASES).map(([name, { prints, keeps }]) => [name, { noAwait: { prints, keeps }, inTurn: { prints, keeps }, pastTurn: { prints, keeps } }])
      expect(Object.fromEntries(ran)).toEqual(Object.fromEntries(all))
    }), 120_000)
})
