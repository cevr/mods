// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: yield* Stream.fromReadableStream({ evaluate: () => Bun.file(fd).stream(), onError: messageOf })
// The worker adapter against its real worker process: the Workers laws, then
// a cell's output and failures, the compute clock, tool calls, and a snapshot
// restored into a fresh worker, values and all. The worker is this repo's own program,
// run in a scratch directory; the adapter has no fake to stand for it.
import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Cause, Clock, Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Option, Predicate, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import type { Json, Listing, Omission } from "../frame.ts"
import { BUN_LAWS, workersLaws, type LawsOn } from "../laws.ts"
import * as Operations from "../operations.ts"
import { Unfinished, Workers, type Answer, type Cell, type CellResult } from "../service.ts"
import { KernelSessionId } from "../session.ts"
import { CallFailed, notATool } from "../tools.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import * as ProcessWorkers from "./workers.ts"

/**
 * The engines the worker host runs, each over the same frames and host: Bun's program (the default), and
 * psychoscript's (psycho-program.ts). Each law holds on both unless it says, in one line, why an engine differs.
 */
/** What an engine's cells show where the engines differ: each field one expectation, each psychoscript value with its why. */
interface Differs {
  /** The laws' own expectations (laws.ts `LawsOn`). */
  readonly laws: LawsOn
  /** The names a restore gives back, in its order, for: `n`, `m`, `f`; the big snapshot; a class; redeclared names. */
  readonly restoredOrder: ReadonlyArray<string>
  readonly restoredBig: ReadonlyArray<string>
  readonly restoredClasses: ReadonlyArray<string>
  readonly restoredRedeclared: ReadonlyArray<string>
  /** `[n, m.get('a'), f(1)]` as shown. */
  readonly shownMixed: string
  /** `kernel.bindings()` sized, after the restore and `fresh`; and a WeakMap's entry. */
  readonly sized: ReadonlyArray<ReadonlyArray<string>>
  readonly gone: Json
  /** The cell that refreshes a handle, and one that kills a listed shell: each ends on the handle's fields. */
  readonly refreshCell: string
  readonly killCell: string
  /** What a snapshot names of the shell handles, and a restored handle's id, state and kill. */
  readonly shellsOmitted: ReadonlyArray<Omission>
  readonly shellRestored: string
  /** Whether a restart names the shell handle, and what a call of its method then shows. */
  readonly methodAfterRestore: readonly [boolean, string]
  /** The typed array the restart probe carries beyond Uint8Array: its property, its read, and what the read shows. */
  readonly floats: { readonly source: string; readonly read: ReadonlyArray<string>; readonly shown: string }
  /** The source of the 16 MiB probe, and what its snapshot names too large. */
  readonly bigSource: string
  readonly bigOmitted: ReadonlyArray<Omission>
  /** The hooks probe's setup, as the engine can write it. */
  readonly setupOf: (setup: string) => string
}

const BUN: Differs = {
  laws: BUN_LAWS,
  restoredOrder: ["f", "n", "m"],
  restoredBig: ["f", "big"],
  restoredClasses: ["Point", "Labelled", "p", "shapes"],
  restoredRedeclared: ["pick", "shift", "gone"],
  shownMixed: "[ 5, 1n, 6 ]",
  sized: [
    ["big", "value", "over 1000"],
    ["f", "declaration", "some"],
    ["fresh", "value", "some"],
  ],
  gone: { name: "gone", kind: "value", bytes: 0, unkept: "live" },
  refreshCell: "(await h.refresh()) === h && [h.state, h.output, h.next]",
  killCell: "(await shells[0].kill()) === shells[0] && [shells[0].state, shells[0].signal]",
  shellsOmitted: ["h", "again", "shells"].map((name) => ({ name, reason: "live" })),
  shellRestored: '[ "sh_1", "killed", "undefined" ]',
  methodAfterRestore: [true, "TypeError"],
  floats: { source: "floats: new Float64Array([1.5]),", read: ["v.floats[0]"], shown: " 1.5" },
  bigSource: "const mid = new Uint8Array(4 * 1024 * 1024).fill(7); const big = new Uint8Array(17 * 1024 * 1024); const small = 1",
  bigOmitted: [{ name: "big", reason: "too-large" }],
  setupOf: (setup) => setup,
}

const PSYCHOSCRIPT: Differs = {
  laws: {
    // psychoscript has no Proxy: an unknown tool read without a call is undefined; a call says it is not a tool here.
    unknownToolRead: "",
    // psychoscript fails a wait on a promise nothing can settle at once, so what hangs is a call never answered.
    hang: { source: "await tools.echo({})", tools: [{ id: "echo", description: "says it back" }], call: () => Effect.never },
  },
  // psychoscript restores the session whole: its names come back sorted, not declarations first.
  restoredOrder: ["f", "m", "n"],
  // psychoscript carries the WeakMap, and lists every binding as a value.
  restoredBig: ["big", "f", "live"],
  restoredClasses: ["Labelled", "Point", "p", "shapes"],
  restoredRedeclared: ["gone", "pick", "shift"],
  // a BigInt inside a shown value cannot cross to the host, so the value shows as its text.
  shownMixed: "5,1,6",
  // psychoscript sizes each binding by the engine's hint; the session is stored whole, so none is over 1000 alone.
  sized: [
    ["big", "value", "some"],
    ["f", "value", "some"],
    ["live", "value", "none"],
    ["fresh", "value", "none"],
  ],
  // a WeakMap is carried, so nothing is unkept.
  gone: { name: "gone", kind: "value", bytes: 0 },
  // a method's result crosses as a copy, so refresh and kill answer a copy of the handle (it is updated itself).
  refreshCell: "(await h.refresh(), [h.state, h.output, h.next])",
  killCell: "(await shells[0].kill(), [shells[0].state, shells[0].signal])",
  // psychoscript carries shell handles with their methods.
  shellsOmitted: [],
  shellRestored: '[ "sh_1", "killed", "function" ]',
  // psychoscript's handle comes back with its methods, so it is not named, and its method answers.
  methodAfterRestore: [false, "answered"],
  // psychoscript has no Float64Array (Uint8Array is its one typed array).
  floats: { source: "", read: [], shown: "" },
  // psychoscript caps an array at 10M elements, so 17 MiB is refused where it is made (checked on its own).
  bigSource: "const mid = new Uint8Array(4 * 1024 * 1024).fill(7); const small = 1",
  bigOmitted: [],
  // psychoscript has no Proxy: the trap is left out of its setup.
  setupOf: (setup) => setup.split("\n").filter((line) => !line.includes("new Proxy")).join("\n"),
}

/** A path as a string literal in a cell's source. */
const quotedPath = Schema.encodeSync(Schema.fromJsonString(Schema.String))

/** A shell call that acts on a shell (`{ action }`) rather than starting one. */
const actedOf = Schema.decodeUnknownOption(Schema.Struct({ action: Schema.String }))

const ENGINES = [
  { name: "bun", program: {}, differs: BUN },
  { name: "psychoscript", program: { program: ProcessWorkers.PSYCHO_WORKER }, differs: PSYCHOSCRIPT },
] as const

for (const engine of ENGINES)
describe(`on ${engine.name}`, () => {
  /** Whether the expectation is Bun's own: each use says why psychoscript differs. */
  const onBun = engine.name === "bun"
  const differs = engine.differs

  /** A scratch directory of the scope's own, removed when the scope closes. */
  const scratch = Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "kernel-workers-"))),
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  )

  /** The directory a scenario's workers start in: its own scratch directory. */
  class Work extends Context.Service<Work, string>()("kernel/test/Work") {}

  const first = KernelSessionId.make("ses_first")

  const none: Cell["call"] = () => Effect.fail(new CallFailed({ message: "no tools in this test" }))
  const cell = (source: string, tools: ReadonlyArray<Listing> = [], call: Cell["call"] = none): Cell => ({ source, tools, call })

  /** `body` with the live workers and a scratch directory, each test its own; every worker is killed and the directory removed when it ends. */
  const scenario = <A, E>(body: Effect.Effect<A, E, Workers | Work | Scope.Scope>, timeoutMs = 5_000, more: Partial<ProcessWorkers.Config> = {}) =>
    Effect.runPromise(Effect.scoped(body).pipe(Effect.provide(Layer.merge(ProcessWorkers.layer({ ...engine.program, timeoutMs, ...more }), Layer.effect(Work, scratch)))))

  workersLaws(
    "the worker processes",
    () => ProcessWorkers.layer({ ...engine.program, timeoutMs: 5_000 }),
    scratch,
    differs.laws,
  )

  /** The session's worker, started. */
  const started = (session = first) =>
    Effect.gen(function* () {
      const workers = yield* Workers
      yield* workers.start(session, yield* Work)
      return workers
    })

  describe("a worker", () => {
    test("returns a cell's console output, then its last value, and what it wrote to stdout apart", () =>
      scenario(
        Effect.gen(function* () {
          const workers = yield* started()
          const result = yield* workers.evaluate(first, cell('console.log("hello"); process.stdout.write("raw\\n"); 6 * 7'))
          expect(result).toMatchObject({ ok: true, display: "hello\n42", output: "raw\n" })
        }),
      ))

    test("answers a throw as a failed evaluation that keeps the bindings made before it", () =>
      scenario(
        Effect.gen(function* () {
          const workers = yield* started()
          const result = yield* workers.evaluate(first, cell('const kept = 1; throw new TypeError("boom")'))
          expect(result).toMatchObject({ ok: false, display: "TypeError: boom", bindings: ["kept"] })
          expect((yield* workers.evaluate(first, cell("kept"))).display).toBe("1")
        }),
      ))

    test("is killed past the compute limit", () =>
      scenario(
        Effect.gen(function* () {
          const workers = yield* started()
          // psychoscript yields while it computes, so it hears the cut: the cell is cut at the limit with its bindings
          // kept (`compute`), where Bun's worker, which cannot hear it, is killed and loses them.
          if (onBun) {
            const lost = yield* Effect.flip(workers.evaluate(first, cell("while (true) {}")))
            expect(lost._tag).toBe("WorkerLost")
            expect(lost.message).toContain("0.3 s of compute")
          } else {
            const cut = yield* workers.evaluate(first, cell("let before = 1; while (true) {}"))
            expect(cut.cut?.reason).toBe("compute")
            expect(cut.snapshot?.bindings.map((binding) => binding.name)).toEqual(["before"])
          }
          expect(yield* workers.alive(first)).toBe(false)
        }),
        300,
      ))

    test("stops its compute clock while a tool call runs", () =>
      scenario(
        Effect.gen(function* () {
          const workers = yield* started()
          const slow: Cell["call"] = (_name, input) => Effect.sleep("500 millis").pipe(Effect.as<Json>(input))
          const result = yield* workers.evaluate(first, cell("await tools.slow({ n: 1 })", [{ id: "slow", description: "waits" }], slow))
          expect(result.ok).toBe(true)
          expect(result.display).toContain("n: 1")
        }),
        300,
      ))

    // Both engines alike (law: second look catches split sleeps 2; timer-wait-is-not-compute).
    test("a timer of 5 s or more with no tool call in flight is refused at once, naming monitor and wake; with one in flight it runs", () =>
      scenario(
        Effect.gen(function* () {
          const workers = yield* started()
          const began = yield* Clock.currentTimeMillis
          for (const source of ["await Bun.sleep(5_000)", "await new Promise((r) => setTimeout(r, 150_000))"]) {
            const refused = yield* workers.evaluate(first, cell(source))
            expect(refused.ok).toBe(false)
            for (const word of ["monitor", "wake"]) expect(refused.display).toContain(word)
          }
          expect((yield* Clock.currentTimeMillis) - began).toBeLessThan(2_000)
          expect((yield* workers.evaluate(first, cell("await Bun.sleep(4_999 - 4_990); await new Promise((r) => setTimeout(r)); 'short'"))).display).toBe("short")
          const slow: Cell["call"] = (_name, input) => Effect.sleep("50 millis").pipe(Effect.as<Json>(input))
          const beside = "const p = tools.slow({ n: 1 }); const t = setTimeout(() => {}, 5_000); clearTimeout(t); await p; 'allowed'"
          expect((yield* workers.evaluate(first, cell(beside, [{ id: "slow", description: "waits" }], slow))).display).toBe("allowed")
        }),
      ))

    // Round 2: a guard timer armed beside real work (a subprocess, a fetch) or doing work of its own is no sleep.
    test.if(onBun)("a 20 s guard timer beside a subprocess or a fetch that ends in under a second, or an abort timer, lets the cell finish", () =>
      scenario(
        Effect.gen(function* () {
          const workers = yield* started()
          const guard = "new Promise((_, no) => setTimeout(no, 20_000))"
          const spawned = yield* workers.evaluate(first, cell(`const p = Bun.spawn(["sleep", "0.2"]); await Promise.race([p.exited, ${guard}]); "spawned"`))
          expect(spawned.display).toBe("spawned")
          const fetched = yield* workers.evaluate(
            first,
            cell(`const s = Bun.serve({ port: 0, fetch: () => new Response("hi") }); const r = await Promise.race([fetch(s.url).then((x) => x.text()), ${guard}]); s.stop(true); r`),
          )
          expect(fetched.display).toBe("hi")
          const aborted = yield* workers.evaluate(first, cell("const c = new AbortController(); const t = setTimeout(() => c.abort(), 20_000); clearTimeout(t); 'armed'"))
          expect(aborted.display).toBe("armed")
          for (const source of ["await Bun.sleep(8_000)", "await new Promise((r) => setTimeout(r, 8_000))"])
            expect((yield* workers.evaluate(first, cell(source))).display).toContain("monitor")
        }),
      ))

    test("throws in the cell on a tool it does not have, naming the tools; a failed call throws its message", () =>
      scenario(
        Effect.gen(function* () {
          const workers = yield* started()
          const read = [{ id: "read", description: "reads" }]
          const unknown = yield* workers.evaluate(first, cell("await tools.nope()", read))
          expect(unknown).toMatchObject({ ok: false, display: "Error: tools.nope is not a tool here. Tools: tools.read" })
          expect((yield* workers.evaluate(first, cell("tools.list()", read))).display).toContain('id: "read"')
          expect((yield* workers.evaluate(first, cell("await tools.read({})", read))).display).toBe("Error: no tools in this test")
        }),
      ))

    test("gives a tool's docs and searches them in the cell, without a tool call", () =>
      scenario(
        Effect.gen(function* () {
          const workers = yield* started()
          const tools: ReadonlyArray<Listing> = [
            { id: "read", description: "Read a file from disk. Long details follow.", input: { type: "object", properties: { path: { type: "string" } } } },
            { id: "grep", description: "Search file contents with a pattern." },
            { id: "docs", description: "A tool that happens to be named docs." },
          ]
          const docs = yield* workers.evaluate(first, cell("JSON.stringify(tools.docs('read'))", tools))
          expect(JSON.parse(docs.display)).toEqual({
            name: "read",
            description: "Read a file from disk. Long details follow.",
            input: { type: "object", properties: { path: { type: "string" } } },
          })
          const found = yield* workers.evaluate(first, cell("JSON.stringify(tools.docs.search('file'))", tools))
          expect(JSON.parse(found.display)).toEqual([
            { name: "grep", summary: "Search file contents with a pattern." },
            { name: "read", summary: "Read a file from disk." },
          ])
          expect((yield* workers.evaluate(first, cell("tools.docs('nope')", tools))).display).toBe("Error: tools.nope is not a tool here. Tools: tools(\"docs\"), tools.grep, tools.read")
          // A tool named like the built-in is still reached by its string.
          expect((yield* workers.evaluate(first, cell("tools.docs('docs').description", tools))).display).toBe("A tool that happens to be named docs.")
        }),
      ))

    test("rejects a cell with the worker's exit when it crashes", () =>
      scenario(
        Effect.gen(function* () {
          const workers = yield* started()
          const lost = yield* Effect.flip(workers.evaluate(first, cell("process.exit(3)")))
          expect(lost.message).toContain("exited (code 3)")
          expect(yield* workers.alive(first)).toBe(false)
        }),
      ))

    test("restores a snapshot into a fresh worker, declarations first", () =>
      scenario(
        Effect.gen(function* () {
          const workers = yield* started()
          yield* workers.evaluate(first, cell('let n = 5; const m = new Map([["a", 1n]]); const f = (x: number): number => x + n'))
          const snapshot = yield* workers.snapshot(first)
          expect(snapshot.omitted).toEqual([])
          yield* workers.start(first, yield* Work)
          // psychoscript restores the session whole, so its names come back sorted, not declarations first.
          expect(yield* workers.restore(first, snapshot.bindings)).toEqual(differs.restoredOrder)
          // psychoscript: a BigInt inside a shown value cannot cross to the host, so the value shows as its text.
          expect((yield* workers.evaluate(first, cell("[n, m.get('a'), f(1)]"))).display).toBe(differs.shownMixed)
        }),
      ))

    test("lists its bindings through kernel.bindings(), restored ones included, and keeps kernel out of them", () =>
      scenario(
        Effect.gen(function* () {
          const workers = yield* started()
          yield* workers.evaluate(first, cell('const big = "x".repeat(1000); const f = () => big; const live = new WeakMap()'))
          const snapshot = yield* workers.snapshot(first)
          yield* workers.start(first, yield* Work)
          // psychoscript carries the WeakMap, lists every binding as a value, and sizes each by the engine's hint.
          expect(yield* workers.restore(first, snapshot.bindings)).toEqual(differs.restoredBig)
          yield* workers.evaluate(first, cell("const fresh = 1"))
          const sized = "JSON.stringify(kernel.bindings().map(({ name, kind, bytes }) => [name, kind, bytes > 1000 ? 'over 1000' : bytes > 0 ? 'some' : 'none']))"
          expect(parsed((yield* workers.evaluate(first, cell(sized))).display)).toEqual(differs.sized)
          const unkept = yield* workers.evaluate(first, cell("const gone = new WeakMap(); JSON.stringify([kernel.bindings('gon'), kernel.bindings('f').map((item) => item.name)])"))
          expect(parsed(unkept.display)).toEqual([[differs.gone], ["f", "fresh"]])
          // No cell can rebind it, and it is never a binding of its own.
          expect((yield* workers.evaluate(first, cell("kernel = 1"))).display).toBe("TypeError: kernel is the kernel's own namespace; choose another name")
          expect((yield* workers.evaluate(first, cell("var kernel = 2"))).ok).toBe(false)
          expect((yield* workers.evaluate(first, cell("typeof kernel.bindings"))).display).toBe("function")
          const names = (yield* workers.snapshot(first)).bindings.map((binding) => binding.name)
          expect(names).not.toContain("kernel")
          expect(names).toContain("fresh")
        }),
      ),
      hangGuard("process-fixture"),
    )

    test("makes a shell result a live handle whose methods call the shell tool with its id, and rebuilds one by id", () =>
      scenario(
        Effect.gen(function* () {
          const workers = yield* started()
          // A shell tool that answers as the fork's does: a handle per call, `{ shells }` for a list.
          const inputs: Json[] = []
          const base = { id: "sh_1", runtimeMs: 5, truncated: false }
          const shell: Cell["call"] = (_name, input) =>
            Effect.sync((): Json => {
              inputs.push(input)
              const asked = input as Record<string, Json>
              if (asked.action === "list")
                return { shells: [{ id: "sh_1", state: "running", runtimeMs: 5, size: 8, description: "Make", command: "make", started: 1, background: true }] }
              if (asked.command !== undefined) return { ...base, state: "running", output: "one\n", next: 4, backgrounded: "start" }
              if (asked.action === "kill") return { ...base, state: "killed", signal: "SIGTERM", output: "", next: 8 }
              if (asked.action === "wait") return { ...base, state: "exited", exitCode: 0, output: "two\n", next: 8 }
              if (asked.lines !== undefined || asked.offset !== undefined) return { ...base, state: "exited", exitCode: 0, output: "one\ntwo\n", next: 8 }
              return { ...base, state: "running", output: "", next: 4 }
            })
          const tools = [{ id: "shell", description: "runs commands" }]
          const run = (source: string) => workers.evaluate(first, cell(source, tools, shell))

          const opened = yield* run('const h = await tools.shell({ command: "make", background: true }); JSON.stringify(h)')
          expect(opened).toMatchObject({ ok: true, bindings: ["h"] })
          // Data only: the methods are not enumerable.
          expect(JSON.parse(opened.display)).toEqual({ ...base, state: "running", output: "one\n", next: 4, backgrounded: "start" })

          // Each method adds what is new to the output the handle holds: a refresh that sees nothing keeps it.
          // psychoscript: a host result crosses as a copy, so refresh answers a copy of h, not h (h itself is updated).
          const refreshed = differs.refreshCell
          expect((yield* run(refreshed)).display).toBe('[ "running", "one\\n", 4 ]')
          expect((yield* run("await h.wait(50); [h.state, h.exitCode, h.output, h.backgrounded]")).display).toBe('[ "exited", 0, "one\\ntwo\\n", "start" ]')
          expect((yield* run("(await h.read({ lines: 2 })).output")).display).toBe("one\ntwo\n")
          expect((yield* run("await h.read({ offset: 4 }); await h.wait(); (await h.kill()).signal")).display).toBe("SIGTERM")
          expect(inputs).toEqual([
            { command: "make", background: true },
            { action: "check", id: "sh_1" },
            { action: "wait", id: "sh_1", ms: 50 },
            { action: "check", id: "sh_1", lines: 2 },
            { action: "check", id: "sh_1", offset: 4 },
            { action: "wait", id: "sh_1", ms: 600_000 },
            { action: "kill", id: "sh_1" },
          ])

          const rebuilt = yield* run('const again = await tools.shell.handle("sh_1"); [again.id, again.state, typeof again.kill]')
          expect(rebuilt.display).toBe('[ "sh_1", "running", "function" ]')
          expect(inputs.at(-1)).toEqual({ action: "check", id: "sh_1" })
          expect((yield* run('await tools.shell.handle("nope")')).display).toBe("TypeError: tools.shell.handle takes a shell ID (sh_…)")

          // One list call; each listed shell is a live handle, its data plain, its read position untouched.
          const listed = yield* run("const shells = await tools.shell.list(); JSON.stringify(shells)")
          expect(inputs.at(-1)).toEqual({ action: "list" })
          expect(JSON.parse(listed.display)).toEqual([
            { id: "sh_1", state: "running", runtimeMs: 5, description: "Make", command: "make", started: 1, background: true, output: "", next: 8, truncated: false },
          ])
          // psychoscript: a method's result crosses as a copy, so kill answers a copy of the handle (it is updated itself).
          const killed = differs.killCell
          expect((yield* run(killed)).display).toBe('[ "killed", "SIGTERM" ]')
          expect(inputs.at(-1)).toEqual({ action: "kill", id: "sh_1" })

          // In a cell, tools.shell only runs a command: a field that acts on a shell throws, naming the method.
          const sent = inputs.length
          const refused = (input: string) => run(`await tools.shell(${input})`).pipe(Effect.map((result) => result.display))
          expect(yield* refused('{ id: "sh_1", kill: true }')).toBe('TypeError: tools.shell takes a command to run, not kill; use (await tools.shell.handle("sh_1")).kill()')
          expect(yield* refused('{ id: "sh_1", wait: 500 }')).toBe('TypeError: tools.shell takes a command to run, not wait; use (await tools.shell.handle("sh_1")).wait(ms)')
          expect(yield* refused('{ id: "sh_1", lines: 5 }')).toBe('TypeError: tools.shell takes a command to run, not lines; use (await tools.shell.handle("sh_1")).read({ lines })')
          expect(yield* refused('{ id: "sh_1", offset: 4 }')).toBe('TypeError: tools.shell takes a command to run, not offset; use (await tools.shell.handle("sh_1")).read({ offset })')
          expect(yield* refused('{ id: "sh_1" }')).toBe('TypeError: tools.shell takes a command to run, not id; use (await tools.shell.handle("sh_1")).refresh()')
          expect(yield* refused("{ kill: true }")).toBe("TypeError: tools.shell takes a command to run, not kill; use (await tools.shell.handle(id)).kill()")
          expect(yield* refused("{ list: true }")).toBe("TypeError: tools.shell takes a command to run, not list; use await tools.shell.list()")
          expect(yield* refused('{ command: "make", wait: 500 }')).toBe("TypeError: tools.shell takes a command to run, not wait; use (await tools.shell.handle(id)).wait(ms)")
          // The tool's own actions on a shell are methods in a cell too.
          expect(yield* refused('{ action: "check", id: "sh_1" }')).toBe('TypeError: tools.shell takes a command to run, not action "check"; use (await tools.shell.handle("sh_1")).refresh()')
          expect(yield* refused('{ action: "wait", id: "sh_1", ms: 500 }')).toBe('TypeError: tools.shell takes a command to run, not action "wait"; use (await tools.shell.handle("sh_1")).wait(ms)')
          expect(yield* refused('{ action: "kill", id: "sh_1" }')).toBe('TypeError: tools.shell takes a command to run, not action "kill"; use (await tools.shell.handle("sh_1")).kill()')
          expect(yield* refused('{ action: "list" }')).toBe("TypeError: tools.shell takes a command to run, not action \"list\"; use await tools.shell.list()")
          expect(yield* refused('{ command: "make", ms: 500 }')).toBe("TypeError: tools.shell takes a command to run, not ms; use (await tools.shell.handle(id)).wait(ms)")
          expect(inputs.length).toBe(sent)
          // A wait takes its limit as agents write it: a number, or { ms }, { timeout } or { timeoutMs }; anything else
          // throws naming those forms and calls nothing.
          const waited = inputs.length
          yield* run("await h.wait({ ms: 70 }); await h.wait({ timeout: 80 }); await h.wait({ timeoutMs: 90 }); await h.wait({}); 'waited'")
          expect(inputs.slice(waited)).toEqual([70, 80, 90, 600_000].map((ms) => ({ action: "wait", id: "sh_1", ms })))
          const wrongWait = "await (async () => { try { await h.wait('soon'); return 'waited' } catch (error) { return error.name + ': ' + error.message } })()"
          expect((yield* run(wrongWait)).display).toBe(
            'TypeError: wait takes the most to wait in ms: wait(5000), wait({ ms: 5000 }), wait({ timeout: 5000 }) or wait({ timeoutMs: 5000 }), not "soon"',
          )
          expect(inputs.length).toBe(waited + 4)
          yield* run("await h.kill(); 'killed'")

          // action run is a command like any other.
          yield* run('await tools.shell({ action: "run", command: "make" })')
          expect(inputs.at(-1)).toEqual({ action: "run", command: "make" })

          // A restart keeps the handle's data; on Bun its methods do not come back, so each handle is named (W13), and they
          // come back through tools.shell.handle; psychoscript carries the handles alive, methods and all.
          const snapshot = yield* workers.snapshot(first)
          expect(snapshot.omitted).toEqual(differs.shellsOmitted)
          yield* workers.start(first, yield* Work)
          yield* workers.restore(first, snapshot.bindings)
          expect((yield* run("[h.id, h.state, typeof h.kill]")).display).toBe(differs.shellRestored)
          // The name is the claim: a handle named in omitted fails on its method's call; one not named answers it.
          const named = snapshot.omitted.some((each) => each.name === "h")
          expect([named, (yield* run("await (async () => { try { await h.kill(); return 'answered' } catch (error) { return error.name } })()")).display]).toEqual([...differs.methodAfterRestore])
          expect((yield* run("typeof (await tools.shell.handle(h.id)).wait")).display).toBe("function")
        }),
      ))
  })

  /**
   * An echo tool that holds every call until the test opens it, counting the
   * calls in flight host-side: it never answers on its own, so what it counts
   * is only what the worker let through. `full` completes when the `target`-th
   * call arrives. Input `{ fail: true }` fails a call.
   */
  const held = (target: number) => {
    let now = 0
    let most = 0
    let arrived = 0
    const full = Deferred.makeUnsafe<boolean>()
    const open = Deferred.makeUnsafe<boolean>()
    const call: Cell["call"] = (_name, input) =>
      Effect.gen(function* () {
        arrived++
        now++
        most = Math.max(most, now)
        if (arrived === target) yield* Deferred.succeed(full, true)
        yield* Deferred.await(open)
        now--
        if (Predicate.hasProperty(input, "fail")) return yield* Effect.fail(new CallFailed({ message: "it failed" }))
        return input
      })
    return { call, full, open, most: () => most }
  }

  const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))
  const echo: ReadonlyArray<Listing> = [{ id: "echo", description: "echoes" }]
  /** A cell's display, with `call` answering its calls. */
  const shown = (source: string, call: Cell["call"], tools = echo) =>
    Effect.gen(function* () {
      const workers = yield* Workers
      return (yield* workers.evaluate(first, cell(source, tools, call))).display
    })

  /** Event-loop turns given to the host after the expected calls arrived, so any call the worker should have held back would arrive too. */
  const SETTLE_TURNS = 200

  /**
   * Runs `source` against a held tool: waits for `expected` calls to reach the
   * host, gives any further call the time to arrive, takes the most in flight
   * (`atOnce`), then opens the tool and lets the cell end. `wrap` sees each call
   * (the journal does).
   */
  const peak = (source: string, expected: number, wrap: (call: Cell["call"]) => Cell["call"] = (call) => call, tools = echo) =>
    Effect.gen(function* () {
      const tool = held(expected)
      const fiber = yield* Effect.forkChild(shown(source, wrap(tool.call), tools))
      yield* Deferred.await(tool.full)
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: SETTLE_TURNS }))
      const atOnce = tool.most()
      yield* Deferred.succeed(tool.open, true)
      const display = yield* Fiber.join(fiber)
      return { display, atOnce, most: tool.most() }
    })

  /** A call that ignores interruption: it never ends, and no stop reaches it (kernel-never-stalls 1b, the probe's rows 3 and 4). */
  const stuck: Cell["call"] = () => Effect.uninterruptible(Effect.never)
  /** The grace of the laws below, short so their bounds read in ms; the slack is the process's own time. */
  const GRACE = 200
  const SLACK = 1_500

  /** How long `effect` took, in ms, run apart so a hang shows as none past `deadline` instead of holding the test. */
  const timed = (effect: Effect.Effect<unknown>, deadline = 5_000) =>
    Effect.gen(function* () {
      const began = yield* Clock.currentTimeMillis
      const running = yield* Effect.forkDetach(effect)
      const ended = yield* Fiber.await(running).pipe(Effect.timeoutOption(deadline))
      const now = yield* Clock.currentTimeMillis
      return Option.map(ended, () => now - began)
    })

  describe("a call that ignores interruption (kernel-never-stalls row 5)", () => {
    for (const atBound of ["interrupt", "detach"] as const)
      test(`holds neither the worker's stop nor the plugin's close past the grace (${atBound})`, () =>
        scenario(
          Effect.gen(function* () {
            const scope = yield* Scope.make()
            const built = yield* Layer.buildWithScope(ProcessWorkers.layer({ ...engine.program, timeoutMs: 5_000, waitMs: 300, graceMs: GRACE, atBound }), scope)
            const workers = Context.get(built, Workers)
            yield* workers.start(first, yield* Work)
            const result = yield* workers.evaluate(first, cell("await tools.stuck({}); 'after'", [{ id: "stuck", description: "Never ends" }], stuck))
            expect(Option.map(Option.fromUndefinedOr(result.cut), (cut) => cut.reason)).toEqual(Option.some("waiting"))
            const stopped = yield* timed(workers.stop(first))
            const closed = yield* timed(Scope.close(scope, Exit.void))
            expect({ stopped: Option.exists(stopped, (ms) => ms <= GRACE + SLACK), closed: Option.exists(closed, (ms) => ms <= GRACE + SLACK) }).toEqual({ stopped: true, closed: true })
          }),
        ), hangGuard("process-fixture"))
  })

  describe("the first cell after a cut retired the worker (first-cell-after-cut)", () => {
    /**
     * On the test clock: a cell cut at its waiting bound, then a new worker restoring what it stored while the clock is
     * moved `slowMs` on under its restore; the restore then ends, and the next cell runs one quick call.
     */
    const afterCut = (slowMs: number, waitMs: number, timeoutMs: number) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        const entered = yield* Deferred.make<true>()
        const release = yield* Deferred.make<true>()
        const beforeRestore = Deferred.succeed(entered, true).pipe(Effect.andThen(Deferred.await(release)))
        const config = { ...engine.program, timeoutMs, waitMs, graceMs: GRACE, beforeRestore }
        const workers = Context.get(yield* Layer.buildWithScope(ProcessWorkers.layer(config), scope), Workers)
        const dir = yield* Work
        yield* workers.start(first, dir)
        const called = yield* Deferred.make<true>()
        const stuckCall: Cell["call"] = () => Deferred.succeed(called, true).pipe(Effect.andThen(Effect.never))
        const cutting = yield* Effect.forkChild(workers.evaluate(first, cell("const kept = 1; await tools.stuck({}); 'after'", [{ id: "stuck", description: "Never ends" }], stuckCall)))
        yield* Deferred.await(called)
        yield* TestClock.adjust(waitMs)
        const cut = yield* Fiber.join(cutting)
        yield* workers.start(first, dir)
        const restoring = yield* Effect.forkChild(Effect.exit(workers.restore(first, Option.match(Option.fromUndefinedOr(cut.snapshot), { onNone: () => [], onSome: (stored) => stored.bindings }))))
        yield* Deferred.await(entered)
        yield* TestClock.adjust(slowMs)
        yield* Deferred.succeed(release, true)
        const restored = yield* Fiber.join(restoring)
        const next = yield* Effect.exit(workers.evaluate(first, cell("await tools.quick({}); kept + 1", [{ id: "quick", description: "Answers at once" }], () => Effect.succeed(1))))
        yield* Scope.close(scope, Exit.void)
        const failure = (exit: Exit.Exit<unknown, { readonly message: string }>) => Option.getOrElse(Option.map(Exit.findErrorOption(exit), (error) => error.message), () => "")
        const shown = Exit.match(next, { onSuccess: (value) => value.display.trim(), onFailure: () => failure(next) })
        return { cut: Option.map(Option.fromUndefinedOr(cut.cut), (each) => each.reason), restored: Exit.isSuccess(restored), restoreWhy: failure(restored), next: shown }
      }).pipe(Effect.provide(TestClock.layer()))

    test("a restore longer than the compute limit is not compute: the next cell runs", () =>
      scenario(
        Effect.gen(function* () {
          const run = yield* afterCut(1_000, 5_000, 500)
          expect({ cut: run.cut, restored: run.restored, next: run.next }).toEqual({ cut: Option.some("waiting"), restored: true, next: "2" })
        }),
      ), hangGuard("process-fixture"))

    test("a restore past the cell's wait is killed in words that name the restore, never the cell's compute", () =>
      scenario(
        Effect.gen(function* () {
          const run = yield* afterCut(1_000, 300, 5_000)
          expect({ restored: run.restored, restore: run.restoreWhy.includes("restore"), compute: run.restoreWhy.includes("of compute") }).toEqual({ restored: false, restore: true, compute: false })
        }),
      ), hangGuard("process-fixture"))
  })

  describe("a cell's snapshot is not its compute (snapshot-is-not-compute)", () => {
    /**
     * On the test clock: a cell whose code ends at once, then its snapshot, slowed by `slowMs` once the worker answered
     * (the hook stands for a host at load); then a next cell.
     */
    const slowSave = (slowMs: number, waitMs: number, timeoutMs: number) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        const entered = yield* Deferred.make<true>()
        const release = yield* Deferred.make<true>()
        const snapshotDelay = Deferred.succeed(entered, true).pipe(Effect.andThen(Deferred.await(release)))
        const workers = Context.get(yield* Layer.buildWithScope(ProcessWorkers.layer({ ...engine.program, timeoutMs, waitMs, graceMs: GRACE, snapshotDelay }), scope), Workers)
        yield* workers.start(first, yield* Work)
        yield* workers.evaluate(first, cell("const kept = 1; 'plain'"))
        const saving = yield* Effect.forkChild(Effect.exit(workers.snapshot(first)))
        yield* Deferred.await(entered)
        yield* TestClock.adjust(slowMs)
        yield* Deferred.succeed(release, true)
        const saved = yield* Fiber.join(saving)
        const next = yield* Effect.exit(workers.evaluate(first, cell("kept + 1")))
        yield* Scope.close(scope, Exit.void)
        const failed = Exit.match(saved, { onSuccess: () => "", onFailure: (cause) => String(cause) })
        const shown = Exit.match(next, { onSuccess: (value) => value.display.trim(), onFailure: (cause) => String(cause) })
        return { saved: Exit.isSuccess(saved), late: failed.includes("SnapshotLate"), compute: failed.includes("of compute"), next: shown }
      }).pipe(Effect.provide(TestClock.layer()))

    test("a snapshot longer than the compute limit is not compute: it is stored, and the kernel lives on", () =>
      scenario(
        Effect.gen(function* () {
          expect(yield* slowSave(1_000, 5_000, 500)).toEqual({ saved: true, late: false, compute: false, next: "2" })
        }),
      ), hangGuard("process-fixture"))

    test("a snapshot past the cell's wait is late, never a death that names compute: the worker keeps the bindings", () =>
      scenario(
        Effect.gen(function* () {
          expect(yield* slowSave(1_000, 300, 5_000)).toEqual({ saved: false, late: true, compute: false, next: "2" })
        }),
      ), hangGuard("process-fixture"))
  })

  describe("the log lines' values (compute-ms-logged)", () => {
    const LIMIT = 500
    /** A field's value in the first logged line that starts with `head`, or -1. */
    const field = (lines: ReadonlyArray<string>, head: string, name: string) =>
      Number(Option.getOrElse(Option.fromNullishOr(new RegExp(`${name}=(\\d+)`).exec(lines.find((line) => line.startsWith(head)) ?? "")?.[1]), () => "-1"))

    /**
     * On the test clock: a cell that calls `tools.hold`, held `heldMs` of clock time, then loops forever; the clock is
     * moved on in steps of `STEP` until the cell ends at its compute limit. Answers the kernel's log lines.
     */
    const STEP = 50
    const looped = (heldMs: number) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        const config = { ...engine.program, timeoutMs: LIMIT, waitMs: 60_000, graceMs: GRACE }
        const workers = Context.get(yield* Layer.buildWithScope(ProcessWorkers.layer(config), scope), Workers)
        yield* workers.start(first, yield* Work)
        const called = yield* Deferred.make<true>()
        const release = yield* Deferred.make<true>()
        const hold: Cell["call"] = () => Deferred.succeed(called, true).pipe(Effect.andThen(Deferred.await(release)), Effect.as(1))
        const ended = yield* Deferred.make<true>()
        yield* Effect.forkChild(Effect.exit(workers.evaluate(first, cell("await tools.hold({}); for (;;) {}", [{ id: "hold", description: "Held" }], hold))).pipe(Effect.ensuring(Deferred.succeed(ended, true))))
        yield* Deferred.await(called)
        yield* TestClock.adjust(heldMs)
        yield* Deferred.succeed(release, true)
        // The worker is real: each step lets its frames in before the clock moves again.
        for (let step = 0; step < 2_000 && !(yield* Deferred.isDone(ended)); step++) {
          yield* Effect.yieldNow
          if (step % 20 === 0) yield* TestClock.adjust(STEP)
        }
        yield* Scope.close(scope, Exit.void)
      }).pipe(Effect.provide(TestClock.layer()))

    /** The log lines `effect` wrote. */
    const linesOf = <A, E>(effect: Effect.Effect<A, E, Work>) => {
      const lines: Array<string> = []
      const logger = Logger.make(({ message }) => void lines.push([message].flat().map(String).join(" ")))
      return effect.pipe(Effect.as(lines), Effect.provide(Logger.layer([logger])))
    }

    test("a cell that loops past its compute limit is logged as charged its limit, never 0", () =>
      scenario(
        Effect.gen(function* () {
          const lines = yield* linesOf(looped(0))
          const at = field(lines, "kernel: cell at its compute limit", "computeMs")
          const cut = field(lines, "kernel: cell cut", "computeMs")
          // The clock is read in its steps: the charge is the limit, at most a step over it.
          expect({ at: at >= LIMIT && at <= LIMIT + STEP, cut: cut >= LIMIT && cut <= LIMIT + STEP }).toEqual({ at: true, cut: true })
        }),
      ), hangGuard("process-fixture"))

    test("a cell held in a call, then looping, is logged as paused for the call and charged its limit for the loop", () =>
      scenario(
        Effect.gen(function* () {
          const lines = yield* linesOf(looped(300))
          const paused = field(lines, "kernel: cell at its compute limit", "pausedMs")
          const charged = field(lines, "kernel: cell at its compute limit", "computeMs")
          // Its wait is the call's stretch, and nothing was in flight when its compute ran out.
          const waited = field(lines, "kernel: cell cut", "waitedMs")
          const inflight = field(lines, "kernel: cell cut", "inflight")
          expect({ paused: paused >= 300 && paused <= 300 + STEP, charged: charged >= LIMIT && charged <= LIMIT + STEP, waited: waited >= 300 && waited <= 300 + STEP, inflight }).toEqual({
            paused: true,
            charged: true,
            waited: true,
            inflight: 0,
          })
        }),
      ), hangGuard("process-fixture"))
  })

  describe("a timer wait is not compute (timer-wait-is-not-compute)", () => {
    // Wide enough that a loaded host's own start of a cell (psychoscript's compile) stays inside the compute limit.
    const LIMIT = 1_000
    const WAIT = 3_000
    /** `body` on the session's worker (`ready`: started now), with the kernel's log lines it wrote. */
    const logged = <A, E>(body: (workers: Workers["Service"]) => Effect.Effect<A, E, Work | Scope.Scope>, ready: Effect.Effect<Workers["Service"], unknown, Work | Workers> = started(first)) => {
      const lines: Array<string> = []
      const logger = Logger.make(({ message }) => void lines.push([message].flat().map(String).join(" ")))
      return Effect.gen(function* () {
        const workers = yield* ready
        return { value: yield* body(workers), lines }
      }).pipe(Effect.provide(Logger.layer([logger])))
    }
    const charged = (lines: ReadonlyArray<string>) => lines.filter((line) => line.startsWith("kernel: cell at its compute limit"))
    const reasonOf = (result: CellResult) => Option.getOrElse(Option.map(Option.fromUndefinedOr(result.cut), (cut) => cut.reason), () => "answered")

    test("a cell that awaits timers past its compute limit, with nothing in flight, answers: the wait is not charged", () =>
      scenario(
        Effect.gen(function* () {
          const { value, lines } = yield* logged((workers) =>
            Effect.all([
              workers.evaluate(first, cell("await new Promise((r) => setTimeout(() => r(1), 2_000)); 'rang'")),
              workers.evaluate(first, cell("for (let i = 0; i < 4; i++) await Bun.sleep(500); 'slept'")),
            ]),
          )
          expect({ shown: value.map((result) => result.display), ended: value.map(reasonOf), charged: charged(lines) }).toEqual({
            shown: ["rang", "slept"],
            ended: ["answered", "answered"],
            charged: [],
          })
        }),
        LIMIT,
        { waitMs: WAIT },
      ), hangGuard("process-fixture"))

    test("a cell idle on a timer past its wait is cut for the timer, its bindings kept, never in words that name compute", () =>
      scenario(
        Effect.gen(function* () {
          const { value, lines } = yield* logged((workers) => workers.evaluate(first, cell("const kept = 1; await new Promise((r) => setTimeout(() => r(1), 60_000)); 'never'")))
          expect({
            reason: reasonOf(value),
            kept: Option.getOrElse(Option.map(Option.fromUndefinedOr(value.snapshot), (snapshot) => snapshot.bindings.map((binding) => binding.name)), () => []),
            charged: charged(lines),
            compute: lines.some((line) => line.includes("of compute")),
          }).toEqual({ reason: "timer", kept: ["kept"], charged: [], compute: false })
        }),
        LIMIT,
        { waitMs: WAIT },
      ), hangGuard("process-fixture"))

    /** A call that runs on past a 400 ms hold as a handle, whose work ends `liveMs` later. */
    const handedOn = (liveMs: number): Cell["call"] => (_name, _input, how) =>
      Effect.sleep(400).pipe(
        Effect.andThen(Option.match(Option.fromUndefinedOr(how.runsOn), { onNone: () => Effect.void, onSome: (tell) => tell(Effect.sleep(liveMs)) })),
        Effect.as(new Unfinished({ handle: "h_1", value: { runtimeMs: 400 } })),
      )
    const beside = (ms: number) => `const p = tools.slow({}).then(() => 1, () => 2); await new Promise((r) => setTimeout(() => r(1), ${ms})); 'rang'`
    const slow = [{ id: "slow", description: "Waits" }]

    test("a timer beside a handle that outlives it answers at the timer: the wait is bounded only once nothing runs", () =>
      scenario(
        Effect.gen(function* () {
          const { value, lines } = yield* logged((workers) => workers.evaluate(first, cell(beside(3_500), slow, handedOn(4_000))))
          expect({ shown: value.display, ended: reasonOf(value), charged: charged(lines) }).toEqual({ shown: "rang", ended: "answered", charged: [] })
        }),
        LIMIT,
        { waitMs: WAIT },
      ), hangGuard("process-fixture"))

    // timer-rest-accounting (mods/kernel/TimerRest.tla): the rest's clock runs only while the cell rests with nothing it
    // started in flight or live, and is its own (what its calls waited is not charged to it); its cut for the timer
    // comes when that clock reaches the wait. Each row's calls stamp the moment their work ends; a cut is timed from the
    // last end, beside which the cell rested: the wait, late by up to EARLY_MS before and LATE_MS after (a loaded host
    // delivers late, never early).
    const EARLY_MS = 250
    const LATE_MS = 2_000
    /** Calls answering in turn by `steps`: after `holdMs`, or past a `holdMs` hold as a handle whose work ends `liveMs` later; each end stamped in `ends`. */
    const timed = (ends: Array<number>, steps: ReadonlyArray<{ readonly holdMs: number; readonly liveMs?: number }>): Cell["call"] => {
      let next = 0
      const stamp = Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sync(() => void ends.push(now)))
      return (_name, _input, how) => {
        const step = steps[next++] ?? { holdMs: 0 }
        return Effect.sleep(step.holdMs).pipe(
          Effect.andThen(
            Option.match(Option.fromUndefinedOr(step.liveMs), {
              onNone: (): Effect.Effect<Answer> => Effect.as(stamp, "done"),
              onSome: (liveMs): Effect.Effect<Answer> =>
                Effect.as(
                  Option.match(Option.fromUndefinedOr(how.runsOn), { onNone: () => Effect.void, onSome: (tell) => tell(Effect.andThen(Effect.sleep(liveMs), stamp)) }),
                  new Unfinished({ handle: "h_1", value: { runtimeMs: step.holdMs } }),
                ),
            }),
          ),
        )
      }
    }
    const rows: ReadonlyArray<{ readonly name: string; readonly source: string; readonly steps: ReadonlyArray<{ readonly holdMs: number; readonly liveMs?: number }>; readonly ended: string; readonly fromEndMs?: number }> = [
      // Nothing started: the rest's clock runs from the cell's start (its own start is the end it is timed from).
      { name: "nothing started", source: "await new Promise((r) => setTimeout(() => r(1), 60_000)); 'never'", steps: [], ended: "timer", fromEndMs: WAIT },
      // The rest beside a call in flight is not the rest's: the clock starts at the call's end.
      { name: "a call ends inside its hold", source: beside(60_000), steps: [{ holdMs: 800 }], ended: "timer", fromEndMs: WAIT },
      // The verifier's 20 s fetch beside a 90 s timer, scaled by a tenth: hold 1 s, end 2 s; the law cuts at 2 + 3 s.
      { name: "a call passes its hold and its handle ends", source: beside(60_000), steps: [{ holdMs: 1_000, liveMs: 1_000 }], ended: "timer", fromEndMs: WAIT },
      // The verifier's 30 s fetch, scaled: its handle ends after the wait would have run out from the start.
      { name: "a handle ends past the wait counted from the start", source: beside(60_000), steps: [{ holdMs: 1_000, liveMs: 2_500 }], ended: "timer", fromEndMs: WAIT },
      { name: "a handle ends, then a call in flight", source: `const q = tools.slow({}).then(() => 1, () => 2); ${beside(60_000)}`, steps: [{ holdMs: 500, liveMs: 500 }, { holdMs: 1_500 }], ended: "timer", fromEndMs: WAIT },
      { name: "a call in flight, then a handle ends", source: `const q = tools.slow({}).then(() => 1, () => 2); ${beside(60_000)}`, steps: [{ holdMs: 500 }, { holdMs: 800, liveMs: 1_200 }], ended: "timer", fromEndMs: WAIT },
      { name: "the timer rings beside a handle", source: beside(2_000), steps: [{ holdMs: 500, liveMs: 3_000 }], ended: "answered" },
      { name: "the timer rings beside a call in flight", source: beside(1_500), steps: [{ holdMs: 2_500 }], ended: "answered" },
    ]
    test("each order of call end, hold, handle end and ring: a rest is cut for the timer at the wait after the last of them, else answers at the timer", () =>
      scenario(
        Effect.gen(function* () {
          const sessionOf = (index: number) => KernelSessionId.make(`ses_rest${index}`)
          // Every worker has answered a cell before any row is timed: none counts its own start, or computes beside another's.
          yield* Effect.forEach(rows, (_, index) => Effect.flatMap(started(sessionOf(index)), (workers) => workers.evaluate(sessionOf(index), cell("await new Promise((r) => setTimeout(r, 1))"))), { concurrency: rows.length })
          const seen = yield* Effect.forEach(
            rows,
            (row, index) =>
              Effect.gen(function* () {
                const ends: Array<number> = [yield* Clock.currentTimeMillis]
                const session = sessionOf(index)
                const { value, lines } = yield* logged((workers) => workers.evaluate(session, cell(row.source, slow, timed(ends, row.steps))), Workers)
                const at = yield* Clock.currentTimeMillis
                const fromEnd = at - Math.max(...ends)
                const onTime = Option.match(Option.fromUndefinedOr(row.fromEndMs), { onNone: () => true, onSome: (due) => fromEnd >= due - EARLY_MS && fromEnd <= due + LATE_MS })
                // The ms from the last end, shown only when off its time.
                return { name: row.name, ended: reasonOf(value), charged: charged(lines), onTime, fromEnd: Option.liftPredicate(fromEnd, () => !onTime) }
              }),
            { concurrency: rows.length },
          )
          expect(seen).toEqual(rows.map((row) => ({ name: row.name, ended: row.ended, charged: [], onTime: true, fromEnd: Option.none() })))
        }),
        LIMIT,
        { waitMs: WAIT },
      ), hangGuard("process-fixture"))

    test("a timer that rings into a loop is charged compute for the loop", () =>
      scenario(
        Effect.gen(function* () {
          const { value } = yield* logged((workers) => Effect.exit(workers.evaluate(first, cell("let before = 1; await new Promise((r) => setTimeout(r, 200)); for (;;) {}"))))
          // psychoscript hears its cut and keeps the bindings; Bun's worker, computing, is killed (as at "is killed past the compute limit").
          const said = Exit.match(value, { onFailure: (cause) => String(Cause.squash(cause)), onSuccess: reasonOf })
          if (onBun) expect(said).toContain(`${LIMIT / 1000} s of compute`)
          else expect(said).toBe("compute")
        }),
        LIMIT,
        { waitMs: WAIT },
      ), hangGuard("process-fixture"))
  })

  describe("one shape across kinds (kernel-never-stalls row 6)", () => {
    /** A host's `action` field, or "" for an input that names none. */
    const actionOf = (input: Json) => {
      if (Predicate.isObject(input) && Predicate.hasProperty(input, "action")) return String(input.action)
      return ""
    }
    /** A host with one handle of each kind: a call the registry keeps, a shell and a subagent, each running. */
    const host: Cell["call"] = (name, input) =>
      Effect.sync((): Json => {
        if (name === "handles.list") return { handles: [{ id: "h_1", kind: "call", state: "Open", tool: "webfetch", startedAt: 1 }] }
        if (name === "handles.get") return { state: "open", kind: "call" }
        if (name === "shell" && actionOf(input) === "list")
          return { shells: [{ id: "sh_1", state: "running", runtimeMs: 5, size: 0, description: "Make", command: "make", started: 1, background: true }] }
        if (name === "shell") return { id: "sh_1", state: "running", runtimeMs: 5, output: "", next: 0, truncated: false }
        return { subagents: [{ sessionID: "ses_c", description: "probe", agent: "worker", state: "running", message: "", note: "" }] }
      })
    const offered = ["shell", "subagents", "handles.list", "handles.get", "handles.cancel", "handles.wait"].map((id) => ({ id, description: id }))
    const read = "JSON.stringify(handles.map((h) => [h.id, h.state, typeof h.refresh, typeof h.stop, Object.keys(h).includes('stop')]))"
    // psychoscript lifts a handle's methods as own enumerable properties (no hidden properties cross from the host).
    const each = (id: string) => [id, "running", "function", "function", !onBun]
    const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

    test("tools.handles.list() gives a live handle of every kind, and tools.handles.handle(id) builds each again", () =>
      scenario(
        Effect.gen(function* () {
          const workers = yield* started()
          const run = (source: string) => workers.evaluate(first, cell(source, offered, host))
          const listed = yield* run(`const handles = await tools.handles.list(); ${read}`)
          expect(parsed(listed.display)).toEqual([each("h_1"), each("sh_1"), each("ses_c")])
          const rebuilt = yield* run(`const handles = []; for (const id of ["h_1", "sh_1", "ses_c"]) handles.push(await tools.handles.handle(id)); ${read}`)
          expect(parsed(rebuilt.display)).toEqual([each("h_1"), each("sh_1"), each("ses_c")])
          expect((yield* run('await tools.handles.handle("h_nope")')).display).toBe("TypeError: tools.handles.handle: no handle h_nope in this session; tools.handles.list() lists them")
        }),
      ), hangGuard("process-fixture"))
  })

  describe("calls in parallel", () => {
    test("a call past the in-flight limit waits for a free slot: Promise.all over 100 calls resolves, 32 in flight and no more", () =>
      scenario(
        Effect.gen(function* () {
          yield* started()
          const run = yield* peak("const got = await Promise.all(Array.from({ length: 100 }, (_, n) => tools.echo({ n }))); got.map((r) => r.n).join(',')", 32)
          expect(run).toEqual({ display: Array.from({ length: 100 }, (_, n) => n).join(","), atOnce: 32, most: 32 })
        }),
      ))

    test("tools.all settles an array or a record of calls, each { ok, value | error }, never throwing for one failure", () =>
      scenario(
        Effect.gen(function* () {
          yield* started()
          const array = yield* peak("JSON.stringify(await tools.all([tools.echo({ n: 1 }), tools.echo({ fail: true }), () => tools.echo({ n: 3 }), 4]))", 3)
          expect(parsed(array.display)).toEqual([
            { ok: true, value: { n: 1 } },
            { ok: false, error: "Error: it failed" },
            { ok: true, value: { n: 3 } },
            { ok: true, value: 4 },
          ])
          expect(array.atOnce).toBe(3)
          const record = yield* peak("JSON.stringify(await tools.all({ a: tools.echo({ n: 1 }), b: () => { throw new TypeError('sync') } }))", 1)
          expect(parsed(record.display)).toEqual({ a: { ok: true, value: { n: 1 } }, b: { ok: false, error: "TypeError: sync" } })
          expect(yield* shown("await tools.all(5)", none)).toBe("TypeError: tools.all takes an array or a record of calls")
        }),
      ))

    test("tools.map runs a call per item, `concurrency` at once and no more, settled in input order", () =>
      scenario(
        Effect.gen(function* () {
          yield* started()
          const two = yield* peak("JSON.stringify(await tools.map([1, 2, 3, 4, 5], (n) => tools.echo(n === 2 ? { fail: true } : { n }), { concurrency: 2 }))", 2)
          expect(parsed(two.display)).toEqual([
            { ok: true, value: { n: 1 } },
            { ok: false, error: "Error: it failed" },
            { ok: true, value: { n: 3 } },
            { ok: true, value: { n: 4 } },
            { ok: true, value: { n: 5 } },
          ])
          expect([two.atOnce, two.most]).toEqual([2, 2])
          // By default as many at once as may be in flight.
          const forty = yield* peak("(await tools.map(Array.from({ length: 40 }, (_, n) => n), (n) => tools.echo({ n }))).every((r) => r.ok)", 32)
          expect(forty).toEqual({ display: "true", atOnce: 32, most: 32 })
          expect(yield* shown("await tools.map([1], (n) => n, { concurrency: 0 })", none)).toBe("TypeError: tools.map's concurrency is a whole number of 1 or more")
        }),
      ))

    test("all and map are the namespace's own: tools.list() leaves them out, and a tool so named is reached by its string", () =>
      scenario(
        Effect.gen(function* () {
          yield* started()
          const tools: ReadonlyArray<Listing> = [...echo, { id: "map", description: "a tool named map" }]
          expect(yield* shown("tools.list().map((t) => t.id).join(',')", none, tools)).toBe("echo,map")
          expect(yield* shown("typeof tools.map", none, tools)).toBe("function")
          expect((yield* peak("(await tools('map')({ n: 9 })).n", 1, (call) => call, tools)).display).toBe("9")
          expect(yield* shown("Object.keys(tools).join(',')", none, tools)).toBe("echo")
        }),
      ))

    test("a returned object's calls are awaited one level deep, a failure shown as its error, and the bound object is left as it was", () =>
      scenario(
        Effect.gen(function* () {
          yield* started()
          // A chained call starts after the first resolves, while the cell still runs.
          const bag = yield* peak("({ a: tools.echo({ n: 1 }), b: tools.echo({ fail: true }), c: tools.echo({ n: 2 }).then((r) => tools.echo({ n: r.n + 1 })), d: 4 })", 3)
          expect(bag.display).toBe('{\n  a: {\n    n: 1,\n  },\n  b: "Error: it failed",\n  c: {\n    n: 3,\n  },\n  d: 4,\n}')
          expect(bag.atOnce).toBe(3)
          expect((yield* peak("[tools.echo({ n: 5 })]", 1)).display).toBe("[\n  {\n    n: 5,\n  }\n]")
          expect((yield* peak("const kept = { p: tools.echo({ n: 6 }) }; kept", 1)).display).toContain("n: 6")
          expect(yield* shown("kept.p instanceof Promise", none)).toBe("true")
        }),
      ))

    test("the journal measures a cell's overlap: one call after another never overlaps; Promise.all, tools.map and a returned object do", () =>
      scenario(
        Effect.gen(function* () {
          yield* started()
          const overlap = (source: string, expected: number) =>
            Effect.gen(function* () {
              const record = Operations.journal(() => Effect.void)
              const journaled = (call: Cell["call"]): Cell["call"] => (name, input, how) =>
                record.around(name, input, Effect.map(call(name, input, how), (value) => ({ content: value, value }))).pipe(Effect.map((outcome) => outcome.value))
              yield* peak(source, expected, journaled)
              return record.metadata()[Operations.CONCURRENCY_KEY]
            })
          expect(yield* overlap("for (const n of [1, 2, 3, 4, 5]) await tools.echo({ n })", 1)).toEqual({ calls: 5, maxInFlight: 1 })
          expect(yield* overlap("await Promise.all([1, 2, 3].map((n) => tools.echo({ n })))", 3)).toEqual({ calls: 3, maxInFlight: 3 })
          expect(yield* overlap("await Promise.all(Array.from({ length: 40 }, (_, n) => tools.echo({ n })))", 32)).toEqual({ calls: 40, maxInFlight: 32 })
          expect(yield* overlap("await tools.map(Array.from({ length: 40 }, (_, n) => n), (n) => tools.echo({ n }))", 32)).toEqual({ calls: 40, maxInFlight: 32 })
          expect(yield* overlap("({ a: tools.echo({ n: 1 }), b: tools.echo({ n: 2 }), c: tools.echo({ n: 3 }) })", 3)).toEqual({ calls: 3, maxInFlight: 3 })
        }),
      ))
  })

  /** Runs `cells` in one worker, then restores its snapshot into a fresh one. */
  const restart = (...cells: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const workers = yield* started()
      for (const source of cells) expect((yield* workers.evaluate(first, cell(source))).ok).toBe(true)
      const snapshot = yield* workers.snapshot(first)
      yield* workers.start(first, yield* Work)
      const restored = yield* workers.restore(first, snapshot.bindings)
      const show = (expression: string) => workers.evaluate(first, cell(expression)).pipe(Effect.map((result) => result.display))
      return { snapshot, restored, show }
    })

  /** What `source` shows in a worker of its own, which stops after it. */
  const shownAlone = (source: string) =>
    Effect.gen(function* () {
      const workers = yield* started()
      const shown = (yield* workers.evaluate(first, cell(source))).display
      yield* workers.stop(first)
      return shown
    })

  describe("a host failure crosses with its name and words, and a subagent handle's methods answer alike (D1)", () => {
    /** A cell's call of every method, each its answer's state or the failure's name and words, joined by " | ". */
    const tried = "const tried = async (method) => { try { const got = await method(); return got.state } catch (error) { return error.name + ': ' + error.message } }"
    const SUBAGENT = { sessionID: "ses_c", description: "probe", agent: "worker", state: "done", message: "hi", note: "" } satisfies Json
    /** The subagent tools a session has: both, or `subagent` alone, the other refused as the host's toolbox refuses it. */
    const subagentCall =
      (offered: boolean): Cell["call"] =>
      (name) => {
        if (name === "subagent") return Effect.succeed<Json>({ sessionID: "ses_c", status: "running" })
        if (offered) return Effect.succeed<Json>({ subagents: [SUBAGENT] })
        return Effect.fail(new CallFailed({ message: notATool("subagents", ["shell", "subagent"]) }))
      }
    const ROWS = [
      { offered: true, tools: ["subagent", "subagents"], when: "offered", answer: "the subagent", shown: "done | done | done" },
      { offered: false, tools: ["subagent"], when: "not offered", answer: "the same named refusal", shown: [1, 2, 3].map(() => `Error: ${notATool("subagents", ["shell", "subagent"])}`).join(" | ") },
    ]
    for (const row of ROWS)
      test(`with subagents ${row.when}, refresh, read and stop answer ${row.answer}, a cell after it was made`, () =>
        scenario(
          Effect.gen(function* () {
            const workers = yield* started()
            const tools = row.tools.map((id) => ({ id, description: id }))
            const run = (source: string) => workers.evaluate(first, cell(source, tools, subagentCall(row.offered)))
            expect((yield* run("const sub = await tools.subagent({ agent: 'worker', prompt: 'x' }); sub.state")).display).toBe("running")
            expect((yield* run(`${tried}; [await tried(() => sub.refresh()), await tried(() => sub.read()), await tried(() => sub.stop())].join(" | ")`)).display).toBe(row.shown)
          }),
        ))

    test("a host module's failure (a file that is not there) keeps its name and words", () =>
      scenario(
        Effect.gen(function* () {
          const workers = yield* started()
          const shown = yield* workers.evaluate(
            first,
            cell('import { readFileSync } from "node:fs"; let got; try { readFileSync("/nonexistent/loop-probe-x/f") } catch (error) { got = JSON.stringify([error.name, error.message]) }; got'),
          )
          const [name = "", message = ""] = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))(shown.display)
          expect([name.length > 0, message.includes("/nonexistent/loop-probe-x/f")]).toEqual([true, true])
        }),
      ))

    /** Each kind of failure a host call can end in, as the cell's call and as a handle's method meet it. */
    const KINDS: ReadonlyArray<{ readonly kind: string; readonly fail: Effect.Effect<never, CallFailed>; readonly shown: string }> = [
      { kind: "a refused tool", fail: Effect.fail(new CallFailed({ message: notATool("probe", []) })), shown: "Error: probe is not a tool here. Tools: none" },
      { kind: "a tool's own failure", fail: Effect.fail(new CallFailed({ message: "the probe broke" })), shown: "Error: the probe broke" },
      // A defect and an interrupt end the call without words of their own: the host names the call that failed.
      { kind: "a defect", fail: Effect.die(new RangeError("the probe died")), shown: "Error: tools.probe failed" },
      { kind: "an interrupt", fail: Effect.interrupt, shown: "Error: tools.probe failed" },
    ]
    for (const each of KINDS)
      test(`${each.kind} keeps its name and words, called and through a handle's method`, () =>
        scenario(
          Effect.gen(function* () {
            const workers = yield* started()
            const shellCall: Cell["call"] = (name, input) => {
              if (name === "probe" || Option.isSome(actedOf(input))) return each.fail
              return Effect.succeed<Json>({ id: "sh_1", state: "running", runtimeMs: 1, output: "", next: 0, truncated: false })
            }
            const tools = [{ id: "probe", description: "fails" }, { id: "shell", description: "runs commands" }]
            const run = (source: string) => workers.evaluate(first, cell(source, tools, shellCall))
            yield* run("const sh = await tools.shell({ command: 'x', background: true })")
            const shown = (yield* run(`${tried}; [await tried(() => tools.probe({})), await tried(() => sh.refresh())].join(" | ")`)).display
            expect(shown).toBe(`${each.shown} | ${each.shown.replace("tools.probe", "tools.shell")}`)
          }),
        ))
  })

  describe("a restart", () => {
    test("keeps a cyclic object's cycles and shared references", () =>
      scenario(
        Effect.gen(function* () {
          const source = "const node = { name: 'a', children: [] }; node.children.push(node); node.twin = node.children"
          // psychoscript refuses a circular value where it is made (a follow-up, outside this engine's first cut).
          if (!onBun) return expect(yield* shownAlone(source)).toBe("TypeError: Array.push result contains a circular value.")
          const { restored, show } = yield* restart(source)
          expect(restored).toEqual(["node"])
          expect(yield* show("[node.children[0] === node, node.twin === node.children, node.name]")).toBe('[ true, true, "a" ]')
        }),
      ))

    test("keeps BigInt, collections, dates, patterns, errors, bytes and bare objects", () =>
      scenario(
        Effect.gen(function* () {
          // psychoscript has no Float64Array (Uint8Array is its one typed array): it refuses it, and keeps the rest.
          if (!onBun) expect(yield* shownAlone("new Float64Array([1.5])")).toBe("ReferenceError: Unknown identifier 'Float64Array'.")
          const floats = differs.floats.source
          const { snapshot, show } = yield* restart(`const v = {
            big: 2n ** 70n,
            map: new Map([[1n, new Set(["a"])]]),
            when: new Date(0),
            pattern: /x+/gi,
            error: Object.assign(new TypeError("bad"), { name: "BadInput" }),
            ${floats}
            buffer: Buffer.from("hi"),
            bare: Object.assign(Object.create(null), { k: 1 }),
          }`)
          expect(snapshot.omitted).toEqual([])
          const read = [
            "v.big",
            "v.map.get(1n).has('a')",
            "v.when.getTime()",
            "v.pattern.flags",
            "v.error instanceof TypeError",
            "v.error.name",
            "v.error.message",
            ...differs.floats.read,
            "Buffer.isBuffer(v.buffer)",
            "v.buffer.toString()",
            "String(Object.getPrototypeOf(v.bare))",
            "v.bare.k",
          ]
          expect(yield* show(`[${read.join(", ")}].join(" ")`)).toBe(`1180591620717411303424 true 0 gi true BadInput bad${differs.floats.shown} true hi null 1`)
        }),
      ))

    test("keeps a binding up to 16 MiB; one over is named too-large and left out", () =>
      scenario(
        Effect.gen(function* () {
          if (!onBun) {
            // psychoscript caps an array at 10M elements, so 17 MiB is refused where it is made; and it stores the session
            // whole, so a session past its limit names every binding too-large (per-binding sizes are a follow-up).
            const workers = yield* started()
            expect((yield* workers.evaluate(first, cell("new Uint8Array(17 * 1024 * 1024).length"))).display).toBe("RangeError: Invalid array length")
            yield* workers.evaluate(first, cell("const a = new Uint8Array(8 * 1024 * 1024).fill(1); const b = new Uint8Array(8 * 1024 * 1024).fill(2); const small = 1"))
            const over = yield* workers.snapshot(first)
            expect(over.omitted).toEqual(["a", "b", "small"].map((name) => ({ name, reason: "too-large" })))
            expect(over.bindings).toEqual([])
            yield* workers.stop(first)
          }
          const { snapshot, restored, show } = yield* restart(
            differs.bigSource,
          )
          expect(snapshot.omitted).toEqual(differs.bigOmitted)
          expect(restored).toEqual(["mid", "small"])
          expect(yield* show("[mid.length, mid[mid.length - 1], small]")).toBe("[ 4194304, 7, 1 ]")
        }),
      ))

    test("keeps a function declaration that calls another top-level function", () =>
      scenario(
        Effect.gen(function* () {
          const { snapshot, show } = yield* restart(
            "function double(n: number): number { return n * 2 }",
            "const offset = 1; function quad(n: number) { return double(double(n)) + offset }",
          )
          expect(snapshot.omitted).toEqual([])
          expect(yield* show("quad(3)")).toBe("13")
        }),
      ))

    test("keeps a class instance's methods, its subclass and its place in other values", () =>
      scenario(
        Effect.gen(function* () {
          const { snapshot, restored, show } = yield* restart(
            "class Point { constructor(public x: number, public y: number) {} norm() { return Math.hypot(this.x, this.y) } }",
            "const Labelled = class extends Point { label = 'p'; describe() { return `${this.label} ${this.norm()}` } }",
            "const p = new Point(3, 4); const shapes = { all: [p, new Labelled(6, 8)] }",
          )
          expect(snapshot.omitted).toEqual([])
          // psychoscript restores the session whole: its names come back sorted, not declarations first.
          expect(restored).toEqual(differs.restoredClasses)
          const read = ["p.norm()", "p instanceof Point", "shapes.all[1].describe()", "shapes.all[1] instanceof Point", "shapes.all[0].norm()"]
          expect(yield* show(`[${read.join(", ")}].join(" ")`)).toBe("5 true p 10 true 5")
        }),
      ))

    test("runs imports again: named, namespace, default and bare", () =>
      scenario(
        Effect.gen(function* () {
          const work = yield* Work
          const helper = join(work, "helper.ts")
          const effect = join(work, "effect.ts")
          yield* Effect.promise(() => Bun.write(helper, "export const shout = (text: string): string => text.toUpperCase()\nexport default (n: number) => n + 1\n"))
          yield* Effect.promise(() => Bun.write(effect, "process.env.KERNEL_TEST_EFFECT = String(process.pid)\n"))
          if (!onBun) {
            // psychoscript has no module loader: a file or a package cannot be imported; node:path and node:fs can, and
            // what they bind comes back after a restart.
            expect(yield* shownAlone(`import { shout as loud } from ${quotedPath(helper)}`)).toStartWith("Error: Cannot import")
            const { snapshot, restored, show } = yield* restart('import * as path from "node:path"; import { basename } from "node:path"')
            expect(snapshot.omitted).toEqual([])
            expect(restored).toEqual(["basename", "path"])
            return expect(yield* show('path.join("a", basename("/x/b"))')).toBe("a/b")
          }
          const { snapshot, restored, show } = yield* restart(
            `import { shout as loud } from ${JSON.stringify(helper)}; import * as path from "node:path"; import next from ${JSON.stringify(helper)}; import ${JSON.stringify(effect)}`,
          )
          expect(snapshot.omitted).toEqual([])
          expect(restored).toEqual(["loud", "path", "next"])
          expect(yield* show('[loud(path.join("a", "b")), next(1), process.env.KERNEL_TEST_EFFECT === String(process.pid)].join(" ")')).toBe("A/B 2 true")
        }),
      ))

    test("keeps a redeclared function's latest version, and a function rebound to a value keeps the value", () =>
      scenario(
        Effect.gen(function* () {
          const { restored, show } = yield* restart(
            "function pick() { return 'first' }; const shift = (n: number) => n - 1; function gone() {}",
            "function pick() { return 'latest' }; let shift = (n: number) => n + 1",
            "gone = 5",
          )
          // psychoscript restores the session whole: its names come back sorted.
          expect(restored).toEqual(differs.restoredRedeclared)
          expect(yield* show("[pick(), shift(1), gone].join(' ')")).toBe("latest 2 5")
        }),
      ))

    test("leaves out and names a closure made inside a function", () =>
      scenario(
        Effect.gen(function* () {
          const { snapshot, restored, show } = yield* restart(
            "function make() { let n = 0; return () => ++n }; const counter = make(); const holder = { counter }; const kept = 1",
          )
          if (onBun) {
            expect(snapshot.omitted).toContainEqual({ name: "counter", reason: "function" })
            expect(snapshot.omitted).toContainEqual({ name: "holder", reason: "function" })
            expect(restored).toEqual(["make", "kept"])
            expect(yield* show("[typeof counter, make()()].join(' ')")).toBe("undefined 1")
          } else {
            // psychoscript carries a closure made inside a function, its captured state included.
            expect(snapshot.omitted).toEqual([])
            expect(restored).toEqual(["counter", "holder", "kept", "make"])
            expect(yield* show("[typeof counter, counter(), holder.counter(), make()()].join(' ')")).toBe("function 1 2 1")
          }
        }),
      ))

    test("leaves out live values and instances no restore can rebuild, each named with its reason", () =>
      scenario(
        Effect.gen(function* () {
          if (!onBun) {
            // psychoscript refuses #private members where they are written, and carries every other value here alive.
            expect(yield* shownAlone("class Vault { #key = 1 }")).toBe("SyntaxError: Private class members (#name) are not supported. Use a regular property instead.")
            const { snapshot, show } = yield* restart(`const pending = Promise.resolve(1)
              const cache = new WeakMap()
              const steps = (function* () { yield 1 })()
              const local = new (class Local {})()
              const lazy = { get v() { return 1 } }`)
            expect(snapshot.omitted).toEqual([])
            return expect(yield* show("[cache instanceof WeakMap, steps.next().value, local.constructor.name, lazy.v].join(' ')")).toBe("true 1 Local 1")
          }
          const { snapshot } = yield* restart(`const pending = Promise.resolve(1)
            const cache = new WeakMap()
            const steps = (function* () {})()
            class Vault { #key = 1; open() { return this.#key } }
            const vault = new Vault()
            const local = new (class Local {})()
            const lazy = { get v() { return 1 } }`)
          for (const omission of [
            { name: "pending", reason: "live" },
            { name: "cache", reason: "live" },
            { name: "steps", reason: "live" },
            { name: "vault", reason: "instance of Vault" },
            { name: "local", reason: "instance of Local" },
            { name: "lazy", reason: "unsupported" },
          ] satisfies Omission[])
            expect(snapshot.omitted).toContainEqual(omission)
        }),
      ))

    test("is taken without running a getter, trap, iterator or hook a cell wrote", () =>
      scenario(
        Effect.gen(function* () {
          const workers = yield* started()
          // The values come first, so only what runs after the hooks are in counts.
          const setup = `var ran = 0
            const lazy = { get x() { ran++; return 1 } }
            const trap = new Proxy({}, { get() { ran++ }, ownKeys() { ran++; return [] }, getOwnPropertyDescriptor() { ran++ }, getPrototypeOf() { ran++; return null } })
            const early = new RangeError("early")
            class Shape { side = 1 }
            const plain = { list: [1, , 3], map: new Map([[1, { polluted: 1 }]]), set: new Set([1]), early, shape: new Shape() }
            Object.defineProperty(Error.prototype, "name", { get() { ran++; return "E" }, configurable: true })
            Error.prepareStackTrace = () => { ran++; return "hooked" }
            plain.late = new Error("late")
            Map.prototype.forEach = function () { ran++ }
            Map.prototype[Symbol.iterator] = function* () { ran++ }
            Set.prototype[Symbol.iterator] = function* () { ran++ }
            Object.defineProperty(Object.prototype, "polluted", { set() { ran++ }, configurable: true })
            ran`
          // psychoscript has no Proxy (the trap is left out of its setup), and its snapshot saves the session as data,
          // running no program code: nothing the cell wrote runs, and every value is carried.
          const ownSetup = differs.setupOf(setup)
          expect((yield* workers.evaluate(first, cell(ownSetup))).display).toBe("0")
          const snapshot = yield* workers.snapshot(first)
          yield* workers.snapshot(first)
          expect((yield* workers.evaluate(first, cell("ran"))).display).toBe("0")
          if (onBun) {
            expect(snapshot.omitted).toContainEqual({ name: "lazy", reason: "unsupported" })
            expect(snapshot.omitted).toContainEqual({ name: "trap", reason: "unsupported" })
          } else expect(snapshot.omitted).toEqual([])
          expect(snapshot.bindings.map((binding) => binding.name)).toContain("plain")
          expect(snapshot.bindings.map((binding) => binding.name)).toContain("Shape")
        }),
      ))
  })
})
