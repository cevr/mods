// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports run the psychoscript worker
// The law of what a cell declares once its turn has ended (mods/kernel/CELL-OUTLIVES-TURN.md (c)): it reads as it does
// in a cell whose turn ends after it, and the session's next cell finds it as the cell left it. One table of cells, run
// on a real worker of each engine through the kernel tool, with what each engine gave before cells could outlive a turn
// (recorded from a run at 67ab953e): where the two differ, a case has a value for each. A slow call ends the turn, and answers when the test says so.
import { describe, expect } from "bun:test"
import { Clock, Deferred, Effect, Formatter, Option, Predicate, Schema } from "effect"
import { it } from "effect-bun-test"
import type { Json } from "@dotfiles/opencode-kernel/frame"
import { type Listed, type Registry, standInRegistry, start } from "./host.fixture.ts"
import { heldClock, outlasting, until } from "./held-clock.fixture.ts"

/** The wait of a cell whose turn is to end first, on the kernels' held clock: a time no other bound of theirs has. */
const WAIT_MS = 2_000
const ENGINES = ["bun", "psychoscript"] as const

/** A line that prints the values of `names`, marked so that no cell's own text reads as its output. */
const shows = (...names: ReadonlyArray<string>) => "console.log('<<' + [" + names.join(", ") + "].map(String).join(' ') + '>>')"
/** What such lines printed in `text`, in order. */
const shownIn = (text: string) => [...text.matchAll(/<<([^'">]*)>>/g)].map(([, said]) => said).join(" | ")
/** An expression whose value is marked the same way: a cell that shows it as its last value. */
const FIVE = "'<<' + 5 + '>>'"
/** What a cell that prints and shows nothing gave. */
const NOTHING = "nothing"

/** A cell in two, its turn ending between `before` and `after`: what `after` prints, and what the session's next cell then does. */
interface Case {
  /** A cell its session ran first. */
  readonly earlier?: string
  readonly before?: string
  readonly after: string
  readonly prints: Said
  readonly next: string
  readonly keeps: Said
}
/** What both engines give, or each. */
type Said = string | Readonly<Record<(typeof ENGINES)[number], string>>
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
  "a let without a value, of a name an earlier cell set": { earlier: "let h = 'old'", after: "let h; " + shows("h"), prints: { bun: "old", psychoscript: "undefined" }, next: shows("h"), keeps: { bun: "old", psychoscript: "undefined" } },
  "a var declared twice": { after: "var v = 1; var v; " + shows("v") + "; var v = 2; " + shows("v"), prints: "1 | 2", next: shows("v"), keeps: "2" },
  "a function, then a var of its name": { after: "function f() { return 1 }\nvar f; " + shows("f()"), prints: "1", next: shows("f()"), keeps: "1" },
  "a var, then a function of its name": { after: "var f; function f() { return 1 }\n" + shows("f()"), prints: "1", next: shows("f()"), keeps: "1" },
  "a value, then a var": { after: FIVE + "; var a", prints: { bun: "5", psychoscript: NOTHING }, next: shows("a"), keeps: "undefined" },
  "a value, then a let": { after: FIVE + "; let b", prints: { bun: "5", psychoscript: NOTHING }, next: shows("b"), keeps: "undefined" },
  "a value, then a let and types": { after: FIVE + "\nlet b: T\ntype T = 1\ninterface I {}", prints: { bun: "5", psychoscript: NOTHING }, next: shows("b"), keeps: "undefined" },
  "a value, then a const of another": { after: "'none'; const c = " + FIVE, prints: { bun: "5", psychoscript: NOTHING }, next: shows("c.length"), keeps: "5" },
  "a class an earlier cell declared": {
    earlier: "class P { x = 1 }; const old = new P()",
    after: "class P { x = 2 }\n" + shows("new P().x", "old instanceof P"),
    prints: "2 false",
    next: shows("new P().x", "old.x", "old instanceof P"),
    keeps: "2 1 false",
  },
  "a var in a block and in loop heads": {
    after: "if (true) { var q = 1 }; for (var i = 0; i < 3; i++) { var w = i }; for (var k in { z: 1 }); for (var [e] of [[4]]); " + shows("q", "i", "w", "k", "e"),
    prints: "1 3 2 z 4",
    next: shows("q", "i", "w", "k", "e"),
    keeps: "1 3 2 z 4",
  },
  "a function declared in a block": { after: "let r; { function g() { return 7 }; r = g() }; " + shows("r", "typeof g"), prints: "7 undefined", next: shows("r", "typeof g"), keeps: "7 undefined" },
  "the top level's this": {
    after: "const at = typeof this === 'undefined' || this === null ? 'none' : 'global'; if (at === 'global') this.a = 1; " + shows("at", "typeof a"),
    prints: { bun: "global number", psychoscript: "none undefined" },
    next: shows("at", "typeof a"),
    keeps: { bun: "global number", psychoscript: "none undefined" },
  },
  "writes through globalThis": {
    after: "globalThis.b = 2; var c = 3; let d = 4; " + shows("b", "globalThis.c", "globalThis.d") + "; globalThis.d = 5; " + shows("d"),
    prints: { bun: "2 3 4 | 5", psychoscript: "2 undefined undefined | 4" },
    next: shows("b", "c", "d"),
    keeps: { bun: "2 3 5", psychoscript: "2 3 4" },
  },
  "a strict cell's": { before: "'use strict'", after: "let m = 3; m = m + 1; " + shows("m"), prints: "4", next: shows("m"), keeps: "4" },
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
    let waiting = 0
    const slow: Listed = { id: "slow", description: "slow", input: Schema.Struct({}), execute: () => Effect.sync(() => void (waiting += 1)).pipe(Effect.andThen(Deferred.await(gate.now)), Effect.as({ content: "done" })) }
    const held = yield* heldClock
    const onHeld = Effect.provideService(Clock.Clock, held.clock)
    // A cell that ends in its turn has the bound a session's has: only the others are to outlast theirs.
    const whole = yield* start({ engine }, { others: SESSIONS }).pipe(onHeld)
    const bounded = yield* start({ engine, waitMs: WAIT_MS }, { registry, tools: [slow], others: SESSIONS }).pipe(onHeld)
    const readOf = (kernel: typeof whole) => (code: string, session: string) => Effect.catch(kernel.call(code, { session }), (error) => Effect.succeed("failed: " + error.message)).pipe(onHeld)
    const [inTurn, inBound] = [readOf(whole), readOf(bounded)]
    /** `beside` is what the session runs between the turn's end and the slow call's answer. */
    const turnEndsIn = (code: string, session: string, beside: Effect.Effect<unknown> = Effect.void) =>
      Effect.gen(function* () {
        gate.now = yield* Deferred.make<void>()
        const before = waiting
        const answer = yield* outlasting(held, WAIT_MS, () => waiting > before, inBound(code, session))
        const cell = Option.map(Option.fromNullishOr(/cont_\w+/.exec(answer)), ([id]) => id)
        if (Option.isNone(cell)) return "failed: its turn did not end first: " + answer
        yield* beside
        yield* Deferred.succeed(gate.now, void 0)
        const ends = () => settles.filter((each) => each.id === cell.value)
        yield* until(() => ends().length > 0)
        const ended = ends()
        return ended.filter((each) => each.outcome !== "succeeded").map(() => "failed: ").join("") + Formatter.formatJson(ended)
      })
    return { inTurn, inBound, turnEndsIn }
  })

/** What `text` shows: its marked values, a failure's own words, or nothing. */
const saidIn = (text: string) => Option.getOrElse(Option.liftPredicate(shownIn(text), (said) => said !== "" || text.startsWith("failed: ")), () => NOTHING) || text
const saidBy = (engine: (typeof ENGINES)[number], said: Said): string => {
  if (Predicate.isString(said)) return said
  return said[engine]
}

const LETS = "let n = 1; const read = () => n\nconst got = await tools.slow({})\nn = n + 1; let late = 'mine'"
/** A cell that runs on and the one its session runs meanwhile. A `var` or a function is the session's own on psychoscript, so only Bun's cell keeps those. */
const SHARED = {
  bun: {
    // Its functions wait for the value they set while the next cell takes the name.
    first: "var v = 1, w; const readv = () => v; const one = tools.slow({}).then(() => 1)\nconst sets = [(async () => { v += await one })(), (async () => { [w = await one] = [] })()]\n" + LETS + "\nawait Promise.all(sets)\nfunction f() { return 'mine' }",
    next: "let n = 'new'; const late = 'new', got = 'new'; var v = 'new', w = 'new'; function f() { return 'new' }",
    reads: ["[read(), readv()]", "n", "late", "got", "v", "w", "f()"],
    keeps: "2,2 2 mine done 2 1 mine",
  },
  psychoscript: { first: LETS, next: "let n = 'new'; const late = 'new', got = 'new'", reads: ["read()", "n", "late", "got"], keeps: "2 2 mine done" },
}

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
      const all = Object.entries(CASES).map(([name, each]) => [name, { prints: saidBy(engine, each.prints), keeps: saidBy(engine, each.keeps) }] as const).map(([name, { prints, keeps }]) => [name, { noAwait: { prints, keeps }, inTurn: { prints, keeps }, pastTurn: { prints, keeps } }])
      expect(Object.fromEntries(ran)).toEqual(Object.fromEntries(all))
    }), 120_000)

  it.scopedLive("law: a name the next cell declares too is that cell's, and the one that runs on keeps its own, in its functions as well", () =>
    Effect.gen(function* () {
      const { inBound, turnEndsIn } = yield* kernelOf(engine)
      const own = SHARED[engine]
      const session = sessionOf("pastTurn", 0)
      const ended = yield* turnEndsIn(own.first + "\n" + shows(...own.reads), session, inBound(own.next, session))
      expect(saidIn(ended)).toBe(own.keeps)
      expect(saidIn(yield* inBound(shows(...own.reads.slice(1)), session))).toBe(own.reads.slice(1).map(() => "new").join(" "))
    }), 60_000)
})
