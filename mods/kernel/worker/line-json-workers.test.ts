// @reads all
// @reads-reason the workers spawn the line-JSON fake (contract/line-json-fake.ts) and, when KERNEL_LUAU_WORKER names it, the real Luau worker
// The Luau engine's host side (line-json-workers.ts), law (b): the same
// Workers service the model uses, over a worker that speaks the line-JSON
// protocol. Each law runs against the suite's fake line-JSON worker (so it runs
// without the real binary), and each has a mutant that turns it red: a proxy
// that breaks one thing on the wire (line-json-proxy.fixture.ts), or the host
// side without the piece the law is about. Law (c): with KERNEL_LUAU_WORKER
// naming the real worker's binary, the same laws run against it, in Luau, and
// report pass or fail per case; without it they are skipped by name.
import { describe, expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { Context, Duration, Effect, Exit, FileSystem, Layer, Option, Path, Schema, type Scope } from "effect"
import { it } from "effect-bun-test"
import { description, kernelInputOf } from "../description.ts"
import type { Json } from "../frame.ts"
import { Workers, type Cell } from "../service.ts"
import { KernelSessionId } from "../session.ts"
import * as LineJsonWorkers from "./line-json-workers.ts"
import { FAKE_STORED, LUAU_STORED } from "../contract/engines.ts"
import { MAX_BINDING_BYTES } from "../limits.ts"

const FAKE = new URL("../contract/line-json-fake.ts", import.meta.url)
const PROXY = new URL("line-json-proxy.fixture.ts", import.meta.url)
const session = KernelSessionId.make("ses_luau_law")

const encodeSteps = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const steps = (...list: ReadonlyArray<Schema.Json>) => encodeSteps(list)

/** The cells each law runs, in the worker's own language. */
interface Cells {
  readonly printAndValue: { readonly source: string; readonly display: string }
  readonly callTool: { readonly source: string; readonly display: string }
  readonly twoCalls: { readonly source: string; readonly display: string }
  readonly forever: string
  readonly bind: string
  readonly readBind: string
  readonly attach: string
  /** Returns 1, "two" and `{ three = 3 }`. */
  readonly threeValues: string
  /** Ends on a table's missing field. */
  readonly missingField: string
  /** Ends on an empty string. */
  readonly emptyString: string
  /** Binds `kept` to data of every kind the store carries and `live` to a function; `readKept` ends on `display`. */
  readonly stored: { readonly source: string; readonly kept: string; readonly live: string; readonly readKept: string; readonly display: string }
  /** Binds `big` to a string one byte over MAX_BINDING_BYTES. */
  readonly big: string
  /** Binds `before` to 7, then awaits a call that is never answered. */
  readonly bindThenForever: string
}

const fakeCells: Cells = {
  printAndValue: { source: steps({ print: "hello" }, { show: 42 }), display: "hello\n42" },
  callTool: { source: steps({ call: "echo", input: { n: 5 }, as: "r" }, { showField: ["r", "n"] }), display: "5" },
  twoCalls: { source: steps({ gather: "echo", inputs: [{ n: 1 }, { n: 2 }] }), display: '[{"n":1},{"n":2}]' },
  forever: steps({ call: "echo", input: { n: 0 }, as: "never" }),
  bind: steps({ let: "answer", value: 41 }),
  readBind: steps({ showVar: "answer" }),
  attach: steps({ attach: ["a.png"] }),
  threeValues: steps({ showMany: [1, "two", { three: 3 }] }),
  missingField: steps({ let: "t", value: {} }, { showField: ["t", "missing"] }),
  emptyString: steps({ show: "" }),
  stored: FAKE_STORED,
  big: steps({ fill: "big", bytes: MAX_BINDING_BYTES + 1 }),
  bindThenForever: steps({ let: "before", value: 7 }, { call: "echo", input: { n: 0 }, as: "never" }),
}

const luauCells: Cells = {
  printAndValue: { source: 'print("hello") return 6 * 7', display: "hello\n42" },
  callTool: { source: "local r = tools.echo({ n = 5 }) return r.n", display: "5" },
  twoCalls: { source: "local all = tools.all({ tools.start.echo({ n = 1 }), tools.start.echo({ n = 2 }) }) return { all[1], all[2] }", display: '[{"n":1},{"n":2}]' },
  forever: "return tools.echo({ n = 0 })",
  bind: "answer = 41",
  readBind: "return answer",
  attach: 'attach("a.png")',
  threeValues: 'return 1, "two", { three = 3 }',
  missingField: "local t = {} return t.missing",
  emptyString: 'return ""',
  stored: LUAU_STORED,
  big: `big = string.rep("x", ${MAX_BINDING_BYTES + 1})`,
  bindThenForever: "before = 7 return tools.echo({ n = 0 })",
}

/** What a law runs against: the worker's command, its cells, and the host side's pieces a mutant may swap. */
interface Target {
  /** The worker's argv, given the paths of the fake and the proxy. */
  readonly command: (paths: Paths) => ReadonlyArray<string>
  readonly cells: Cells
  readonly prelude: (source: string) => string
  /** Wraps the workers (a mutant's change to the host side). */
  readonly wrap: (layer: Layer.Layer<Workers>) => Layer.Layer<Workers>
  /** The engine the description is asked for: none is the option left out. */
  readonly engine: Option.Option<"luau">
  /** A worker that crashes under a cell: the crash is the host's to report, so every target uses the same stand-in (CRASH). */
  readonly crash: (paths: Paths) => ReadonlyArray<string>
}

interface Paths {
  readonly fake: string
  readonly proxy: string
}

const pathsOf = Effect.gen(function* () {
  const path = yield* Path.Path
  return { fake: yield* path.fromFileUrl(FAKE), proxy: yield* path.fromFileUrl(PROXY) }
}).pipe(Effect.orDie)

/** A worker that answers open with ready, reads one more line, then exits 3: a crash under a cell. */
const CRASH: ReadonlyArray<string> = ["/bin/sh", "-c", "read l; printf '%s\\n' '{\"type\":\"ready\",\"seq\":1,\"cell\":\"\",\"session\":\"s\"}'; read l; exit 3"]

const fake: Target = { command: (paths) => ["bun", paths.fake], cells: fakeCells, prelude: LineJsonWorkers.withAttachRefused, wrap: (layer) => layer, engine: Option.some("luau"), crash: () => CRASH }
/** The fake as a worker from before the protocol's additive fields (no `ended.values`, no snapshot frames). */
const old = (target: Target): Target => ({ ...target, command: (paths) => [...target.command(paths), "old"] })
const behind = (target: Target, mutation: string): Target => ({ ...target, command: (paths) => ["bun", paths.proxy, mutation, ...target.command(paths)] })

type Services = FileSystem.FileSystem | Path.Path | Scope.Scope

/** `body` on a started worker of `target` in a scratch directory; the scope ends the worker and removes the directory. */
const run = <A, E>(target: Target, body: (workers: Workers["Service"], directory: string) => Effect.Effect<A, E, Services>, timeoutMs = 5_000) =>
  Effect.gen(function* () {
    const paths = yield* pathsOf
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "kernel-luau-" })
    const layer = target.wrap(LineJsonWorkers.layer({ command: target.command(paths), timeoutMs, prelude: target.prelude }).pipe(Layer.provide(BunServices.layer)))
    const workers = Context.get(yield* Layer.build(layer), Workers)
    yield* workers.start(session, directory)
    return yield* body(workers, directory)
  }).pipe(Effect.orDie)

const echo: Cell["call"] = (_name, input) => Effect.succeed(input)
/** The input's `n`, or -1. */
const nOf = (input: Json) => Option.getOrElse(Schema.decodeUnknownOption(Schema.Struct({ n: Schema.Number }))(input), () => ({ n: -1 })).n
const tools = [{ id: "echo", description: "Answers its input's n." }]
const cell = (source: string, call: Cell["call"] = echo, extra: Partial<Cell> = {}): Cell => ({ source, tools, call, ...extra })

interface Law {
  readonly name: string
  readonly check: (target: Target) => Effect.Effect<void, never, Services>
  readonly mutant: (target: Target) => Target
}

const LAWS: ReadonlyArray<Law> = [
  {
    name: "a cell evaluates: its output, then its value",
    check: (target) =>
      run(target, (workers) =>
        Effect.gen(function* () {
          const result = yield* workers.evaluate(session, cell(target.cells.printAndValue.source))
          expect(result).toMatchObject({ ok: true, display: target.cells.printAndValue.display, attached: [] })
        }),
      ),
    mutant: (target) => behind(target, "drop-output"),
  },
  {
    name: "a tool call goes out with its input and its result comes back into the cell",
    check: (target) =>
      run(target, (workers) =>
        Effect.gen(function* () {
          const seen: Array<{ readonly name: string; readonly input: Json; readonly explicit: boolean }> = []
          const call: Cell["call"] = (name, input, how) => Effect.sync(() => void seen.push({ name, input, explicit: how.explicit })).pipe(Effect.andThen(echo(name, input, how)))
          const result = yield* workers.evaluate(session, cell(target.cells.callTool.source, call))
          expect(seen).toEqual([{ name: "echo", input: { n: 5 }, explicit: false }])
          expect(result).toMatchObject({ ok: true, display: target.cells.callTool.display })
        }),
      ),
    mutant: (target) => behind(target, "corrupt-result"),
  },
  {
    name: "two calls settle in either order",
    check: (target) =>
      run(target, (workers) =>
        Effect.gen(function* () {
          for (const slow of [1, 2]) {
            const call: Cell["call"] = (name, input, how) => echo(name, input, how).pipe(Effect.delay(Duration.millis(Number(nOf(input) === slow) * 80)))
            const result = yield* workers.evaluate(session, cell(target.cells.twoCalls.source, call, { waitMs: 2_000 }))
            expect(result).toMatchObject({ ok: true, display: target.cells.twoCalls.display })
          }
        }),
      ),
    mutant: (target) => behind(target, "first-result-only"),
  },
  {
    name: "a cut ends the cell, unthrown as a Bun cut is: past its wait the call is kept as a handle and the worker retired",
    check: (target) =>
      run(target, (workers) =>
        Effect.gen(function* () {
          const result = yield* workers.evaluate(session, cell(target.cells.forever, () => Effect.never, { waitMs: 150 }))
          // The cell did not throw: the answer is no error, its cut lines say what happened (worker/program.ts `cut`).
          expect(result.ok).toBe(true)
          const cut = Option.fromUndefinedOr(result.cut)
          expect(Option.map(cut, (each) => each.reason)).toEqual(Option.some("waiting"))
          expect(Option.map(cut, (each) => each.detached.map((call) => call.name))).toEqual(Option.some(["echo"]))
          expect(Option.map(cut, (each) => each.calls.map((call) => call.state))).toEqual(Option.some(["pending"]))
          for (const each of Option.toArray(cut)) for (const call of each.detached) yield* call.interrupt
          expect(yield* workers.alive(session)).toBe(false)
        }),
      ),
    mutant: (target) => behind(target, "no-cut-answer"),
  },
  {
    name: "a crash of the worker is reported as today's crash is",
    check: (target) =>
      run(
        { ...target, command: target.crash },
        (workers) =>
          Effect.gen(function* () {
            const lost = yield* Effect.flip(workers.evaluate(session, cell(target.cells.printAndValue.source)))
            expect(lost._tag).toBe("WorkerLost")
            expect(lost.message).toStartWith("The kernel worker exited (code 3)")
            expect(yield* workers.alive(session)).toBe(false)
          }),
        1_500,
      ),
    mutant: (target) => ({ ...target, crash: (paths) => ["bun", paths.proxy, "swallow-exit", ...target.crash(paths)] }),
  },
  {
    name: "a restart restores the stored values of every data kind, and names each global it cannot keep with why",
    check: (target) =>
      run(target, (workers, directory) =>
        Effect.gen(function* () {
          const { stored } = target.cells
          expect((yield* workers.evaluate(session, cell(stored.source))).ok).toBe(true)
          const snapshot = yield* workers.snapshot(session)
          expect(snapshot.bindings.map((binding) => binding.name)).toEqual([stored.kept])
          expect(snapshot.omitted).toEqual([{ name: stored.live, reason: "function" }])
          yield* workers.stop(session)
          yield* workers.start(session, directory)
          expect(yield* workers.restore(session, snapshot.bindings)).toEqual([stored.kept])
          expect(yield* workers.evaluate(session, cell(stored.readKept))).toMatchObject({ ok: true, display: stored.display })
        }),
      ),
    mutant: (target) => behind(target, "no-snapshot"),
  },
  {
    name: "a binding over MAX_BINDING_BYTES is not stored, and is named too-large",
    check: (target) =>
      run(target, (workers) =>
        Effect.gen(function* () {
          expect((yield* workers.evaluate(session, cell(target.cells.big))).ok).toBe(true)
          const snapshot = yield* workers.snapshot(session)
          expect(snapshot.bindings).toEqual([])
          expect(snapshot.omitted).toEqual([{ name: "big", reason: "too-large" }])
        }),
      ),
    mutant: (target) => behind(target, "no-snapshot"),
  },
  {
    name: "a cut stores the globals of the worker it retires",
    check: (target) =>
      run(target, (workers) =>
        Effect.gen(function* () {
          const result = yield* workers.evaluate(session, cell(target.cells.bindThenForever, () => Effect.never, { waitMs: 150 }))
          for (const each of Option.toArray(Option.fromUndefinedOr(result.cut))) for (const call of each.detached) yield* call.interrupt
          expect(result.cut?.reason).toBe("waiting")
          expect(result.snapshot?.bindings.map((binding) => binding.name)).toEqual(["before"])
          expect(yield* workers.alive(session)).toBe(false)
        }),
      ),
    mutant: (target) => behind(target, "no-snapshot"),
  },
  {
    name: "a worker without snapshots (no ready.snapshot) keeps today's notice: a new worker defines none, and names each global lost",
    check: (target) =>
      run(behind(target, "no-snapshot"), (workers, directory) =>
        Effect.gen(function* () {
          expect((yield* workers.evaluate(session, cell(target.cells.bind))).bindings).toEqual(["answer"])
          const stored = yield* workers.snapshot(session)
          expect(stored.bindings.map((binding) => binding.name)).toEqual(["answer"])
          yield* workers.stop(session)
          yield* workers.start(session, directory)
          expect(yield* workers.restore(session, stored.bindings)).toEqual([])
          expect((yield* workers.evaluate(session, cell(target.cells.readBind))).display).toBe("nil")
        }),
      ),
    // The host side claiming the stored names back, as a snapshot engine would.
    mutant: (target) => ({
      ...target,
      wrap: (layer) =>
        Layer.effect(
          Workers,
          Effect.gen(function* () {
            const inner = yield* Workers
            return Workers.of({ ...inner, restore: (_session, bindings) => Effect.succeed(bindings.map((binding) => binding.name)) })
          }),
        ).pipe(Layer.provide(layer)),
    }),
  },
  {
    name: "a cell that returns three values shows all three, in order, tab-separated",
    check: (target) =>
      run(target, (workers) =>
        Effect.gen(function* () {
          const result = yield* workers.evaluate(session, cell(target.cells.threeValues))
          expect(result).toMatchObject({ ok: true, display: '1\ttwo\t{"three":3}' })
        }),
      ),
    mutant: old,
  },
  {
    name: "a missing field shows as nil and an empty string as \"\", so the two differ",
    check: (target) =>
      run(target, (workers) =>
        Effect.gen(function* () {
          expect(yield* workers.evaluate(session, cell(target.cells.missingField))).toMatchObject({ ok: true, display: "nil" })
          expect(yield* workers.evaluate(session, cell(target.cells.emptyString))).toMatchObject({ ok: true, display: '""' })
        }),
      ),
    mutant: old,
  },
  {
    name: "an attach is refused with the words",
    check: (target) =>
      run(target, (workers) =>
        Effect.gen(function* () {
          const result = yield* workers.evaluate(session, cell(target.cells.attach))
          expect(result.ok).toBe(false)
          expect(result.display).toContain(LineJsonWorkers.ATTACH_REFUSED)
          expect(result.attached).toEqual([])
        }),
      ),
    mutant: (target) => ({ ...target, prelude: (source) => source }),
  },
  {
    name: "the description is the Luau one",
    check: (target) =>
      Effect.sync(() => {
          const limits = { timeoutMs: 30_000, viewChars: 8_000 }
          const read = [{ name: "read", description: "Read a file. More.", input: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }]
          const text = Option.match(target.engine, { onNone: () => description(limits, read), onSome: (engine) => description({ ...limits, engine }, read) })
          expect(text).toStartWith("Run Luau in a persistent kernel")
          expect(text).toContain("Not on this engine: attach")
          expect(text).toContain("tools.start.<id>(input)")
          expect(text).toContain("## Tools\n\n- tools.read({ path: string }): Read a file.")
          expect(text).not.toContain("TypeScript")
          expect(Schema.toJsonSchemaDocument(kernelInputOf(Option.getOrElse(target.engine, (): "bun" | "luau" => "bun"))).schema).toMatchObject({ properties: { code: { description: "Luau to run at the kernel's top level" } } })
        }),
    mutant: (target) => ({ ...target, engine: Option.none() }),
  },
]

const lawTest = it.scopedLive.layer(BunServices.layer)

describe("law (b): the Luau engine's host side over the fake line-JSON worker", () => {
  for (const law of LAWS) lawTest(law.name, () => law.check(fake), 20_000)
})

describe("law (b)'s teeth: each law's mutant is red", () => {
  for (const law of LAWS)
    lawTest(
      `mutant of: ${law.name}`,
      () => Effect.map(Effect.exit(law.check(law.mutant(fake))), (exit) => expect(Exit.isFailure(exit)).toBe(true)),
      20_000,
    )
})

const REAL = Option.filter(Option.fromUndefinedOr(import.meta.env.KERNEL_LUAU_WORKER), (path) => path !== "")

/** The real worker as a target: its binary, the Luau cells and the Luau prelude. */
const real = (binary: string): Target => ({ command: () => [binary], cells: luauCells, prelude: LineJsonWorkers.withAttachRefused, wrap: (layer) => layer, engine: Option.some("luau"), crash: () => CRASH })

describe("law (c): the same laws against the real Luau worker (KERNEL_LUAU_WORKER)", () => {
  for (const law of LAWS)
    Option.match(REAL, {
      onNone: () => test.skip(`luau: ${law.name} (skipped: KERNEL_LUAU_WORKER names no binary)`, () => {}),
      onSome: (binary) => lawTest(`luau: ${law.name}`, () => law.check(real(binary)), 20_000),
    })
})
