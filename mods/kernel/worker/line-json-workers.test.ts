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
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Effect, Layer, Option, Schema, Scope } from "effect"
import { description, kernelInputOf } from "../description.ts"
import type { Json } from "../frame.ts"
import { Workers, type Cell } from "../service.ts"
import { KernelSessionId } from "../session.ts"
import * as LineJsonWorkers from "./line-json-workers.ts"

const FAKE = join(import.meta.dir, "../contract/line-json-fake.ts")
const PROXY = join(import.meta.dir, "line-json-proxy.fixture.ts")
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
}

const fakeCells: Cells = {
  printAndValue: { source: steps({ print: "hello" }, { show: 42 }), display: "hello\n42" },
  callTool: { source: steps({ call: "echo", input: { n: 5 }, as: "r" }, { showField: ["r", "n"] }), display: "5" },
  twoCalls: { source: steps({ gather: "echo", inputs: [{ n: 1 }, { n: 2 }] }), display: '[{"n":1},{"n":2}]' },
  forever: steps({ call: "echo", input: { n: 0 }, as: "never" }),
  bind: steps({ let: "answer", value: 41 }),
  readBind: steps({ showVar: "answer" }),
  attach: "attach",
}

const luauCells: Cells = {
  printAndValue: { source: 'print("hello") return 6 * 7', display: "hello\n42" },
  callTool: { source: "local r = tools.echo({ n = 5 }) return r.n", display: "5" },
  twoCalls: { source: "local all = tools.all({ tools.start.echo({ n = 1 }), tools.start.echo({ n = 2 }) }) return { all[1], all[2] }", display: '[{"n":1},{"n":2}]' },
  forever: "return tools.echo({ n = 0 })",
  bind: "answer = 41",
  readBind: "return answer",
  attach: 'attach("a.png")',
}

/** The fake's stand-in for the Luau prelude: a cell that is the word `attach` raises the refusal. */
const fakeAttach = (source: string) => (source === "attach" ? steps({ throw: LineJsonWorkers.ATTACH_REFUSED }) : source)

/** What a law runs against: the worker's command, its cells, and the host side's pieces a mutant may swap. */
interface Target {
  readonly command: ReadonlyArray<string>
  readonly cells: Cells
  readonly prelude: (source: string) => string
  /** Wraps the workers (a mutant's change to the host side). */
  readonly wrap: (layer: Layer.Layer<Workers>) => Layer.Layer<Workers>
  readonly engine: "luau" | undefined
  /** A worker that crashes under a cell: the crash is the host's to report, so every target uses the same stand-in (CRASH). */
  readonly crash: ReadonlyArray<string>
}

/** A worker that answers open with ready, reads one more line, then exits 3: a crash under a cell. */
const CRASH = ["/bin/sh", "-c", "read l; printf '%s\\n' '{\"type\":\"ready\",\"seq\":1,\"cell\":\"\",\"session\":\"s\"}'; read l; exit 3"]

const fake: Target = { command: ["bun", FAKE], cells: fakeCells, prelude: fakeAttach, wrap: (layer) => layer, engine: "luau", crash: CRASH }
const behind = (target: Target, mutation: string): Target => ({ ...target, command: ["bun", PROXY, mutation, ...target.command] })

const scratch = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "kernel-luau-"))),
  (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
)

const run = <A, E>(target: Target, body: (workers: Workers["Service"]) => Effect.Effect<A, E, Scope.Scope>, timeoutMs = 5_000) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const workers = yield* Workers
        yield* workers.start(session, yield* scratch)
        return yield* body(workers)
      }),
    ).pipe(
      Effect.provide(target.wrap(LineJsonWorkers.layer({ command: target.command, timeoutMs, prelude: target.prelude }).pipe(Layer.provide(BunServices.layer)))),
    ),
  )

const echo: Cell["call"] = (_name, input) => Effect.succeed(input)
/** The input's `n`, or -1. */
const nOf = (input: Json) => Option.getOrElse(Schema.decodeUnknownOption(Schema.Struct({ n: Schema.Number }))(input), () => ({ n: -1 })).n
const tools = [{ id: "echo", description: "Answers its input's n." }]
const cell = (source: string, call: Cell["call"] = echo, extra: Partial<Cell> = {}): Cell => ({ source, tools, call, ...extra })

interface Law {
  readonly name: string
  readonly check: (target: Target) => Promise<unknown>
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
            const call: Cell["call"] = (name, input, how) => echo(name, input, how).pipe(Effect.delay(nOf(input) === slow ? "80 millis" : "0 millis"))
            const result = yield* workers.evaluate(session, cell(target.cells.twoCalls.source, call, { waitMs: 2_000 }))
            expect(result).toMatchObject({ ok: true, display: target.cells.twoCalls.display })
          }
        }),
      ),
    mutant: (target) => behind(target, "first-result-only"),
  },
  {
    name: "a cut ends the cell: past its wait the call is kept as a handle and the worker retired",
    check: (target) =>
      run(target, (workers) =>
        Effect.gen(function* () {
          const result = yield* workers.evaluate(session, cell(target.cells.forever, () => Effect.never, { waitMs: 150 }))
          expect(result.ok).toBe(false)
          expect(result.cut?.reason).toBe("waiting")
          expect(result.cut?.detached.map((call) => call.name)).toEqual(["echo"])
          expect(result.cut?.calls.map((call) => call.state)).toEqual(["pending"])
          for (const call of result.cut?.detached ?? []) yield* call.interrupt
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
    mutant: (target) => ({ ...target, crash: ["bun", PROXY, "swallow-exit", ...target.crash] }),
  },
  {
    name: "reset gives an empty engine: a new worker defines nothing it held, and names each global lost",
    check: (target) =>
      run(target, (workers) =>
        Effect.gen(function* () {
          expect((yield* workers.evaluate(session, cell(target.cells.bind))).bindings).toEqual(["answer"])
          const stored = yield* workers.snapshot(session)
          expect(stored.bindings.map((binding) => binding.name)).toEqual(["answer"])
          yield* workers.stop(session)
          yield* workers.start(session, yield* scratch)
          expect(yield* workers.restore(session, stored.bindings)).toEqual([])
          expect((yield* workers.evaluate(session, cell(target.cells.readBind))).display).toBe("")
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
      Effect.runPromise(
        Effect.sync(() => {
          const words = { timeoutMs: 30_000, viewChars: 8_000, engine: target.engine }
          const text = description(words, [{ name: "read", description: "Read a file. More.", input: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }])
          expect(text).toStartWith("Run Luau in a persistent kernel")
          expect(text).toContain("Not on this engine: attach")
          expect(text).toContain("tools.start.<id>(input)")
          expect(text).toContain("## Tools\n\n- tools.read({ path: string }): Read a file.")
          expect(text).not.toContain("TypeScript")
          expect(Schema.toJsonSchemaDocument(kernelInputOf(target.engine)).schema).toMatchObject({ properties: { code: { description: "Luau to run at the kernel's top level" } } })
        }),
      ),
    mutant: (target) => ({ ...target, engine: undefined }),
  },
]

describe("law (b): the Luau engine's host side over the fake line-JSON worker", () => {
  for (const law of LAWS) test(law.name, () => law.check(fake), 20_000)
})

describe("law (b)'s teeth: each law's mutant is red", () => {
  for (const law of LAWS) test(`mutant of: ${law.name}`, () => expect(law.check(law.mutant(fake))).rejects.toThrow(), 20_000)
})

const REAL = Option.filter(Option.fromUndefinedOr(process.env.KERNEL_LUAU_WORKER), (path) => path !== "")

describe("law (c): the same laws against the real Luau worker (KERNEL_LUAU_WORKER)", () => {
  for (const law of LAWS) {
    const name = `luau: ${law.name}`
    Option.match(REAL, {
      onNone: () => test.skip(`${name} (skipped: KERNEL_LUAU_WORKER names no binary)`, () => undefined),
      onSome: (binary) =>
        test(name, () => law.check({ command: [binary], cells: luauCells, prelude: LineJsonWorkers.withAttachRefused, wrap: (layer) => layer, engine: "luau", crash: CRASH }), 20_000),
    })
  }
})
