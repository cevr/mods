// The psychoscript engine's words and limits, through the real host (workers.ts): each sentence of its description
// (description.ts PSYCHOSCRIPT_SENTENCES) is pinned here to a cell that shows it, so the words cannot drift from the
// engine, and each limit the words name is a law.
import { describe, expect } from "bun:test"
import { Context, Deferred, Effect, Layer, Option, Schedule, Schema, Scope } from "effect"
import { it } from "effect-bun-test"
import { description, PSYCHOSCRIPT_SENTENCES } from "../description.ts"
import type { Json } from "../frame.ts"
import { MAX_CONTINUATIONS } from "../limits.ts"
import { Workers, type Cell, type ContinuationEnd } from "../service.ts"
import { KernelSessionId } from "../session.ts"
import { CallFailed } from "../tools.ts"
import * as ProcessWorkers from "./workers.ts"
import { scratch } from "../../../tests/scratch.ts"

class Work extends Context.Service<Work, string>()("test/PsychoWork") {}
/** The worker's directory: a scratch directory of the run's own, removed when its scope closes. */
const scratchWork = Effect.map(
  Effect.acquireRelease(Effect.sync(() => scratch("kernel-psycho-")), (dir) => Effect.sync(() => dir[Symbol.dispose]())),
  (dir) => dir.path,
)
const session = KernelSessionId.make("ses_psycho")
/** A shell call that acts on a shell (`{ action }`) rather than starting one. */
const actedOf = Schema.decodeUnknownOption(Schema.Struct({ action: Schema.String }))
const none: Cell["call"] = () => Effect.fail(new CallFailed({ message: "no tools in this test" }))
const cell = (source: string, tools: Cell["tools"] = [], call: Cell["call"] = none): Cell => ({ source, tools, call })

/** A worker's compute limit, and the host's grace for a cut, where it is not the default. */
interface Limits {
  readonly timeoutMs: number
  readonly graceMs: Option.Option<number>
}
const DEFAULT: Limits = { timeoutMs: 5_000, graceMs: Option.none() }
const layerOf = (limits: Limits) =>
  ProcessWorkers.layer(
    Option.match(limits.graceMs, {
      onNone: () => ({ program: ProcessWorkers.PSYCHO_WORKER, timeoutMs: limits.timeoutMs }),
      onSome: (graceMs) => ({ program: ProcessWorkers.PSYCHO_WORKER, timeoutMs: limits.timeoutMs, graceMs }),
    }),
  )

/** `body` with a started psychoscript worker under `limits`. */
const inWorker =
  (limits: Limits) =>
  <A, E>(body: Effect.Effect<A, E, Workers | Work | Scope.Scope>) =>
    Effect.gen(function* () {
      const workers = yield* Workers
      yield* workers.start(session, yield* Work)
      yield* body
    }).pipe(Effect.provide(Layer.merge(layerOf(limits), Layer.effect(Work, scratchWork))))
const shows = (source: string) => Workers.use((workers) => workers.evaluate(session, cell(source))).pipe(Effect.map((result) => result.display))
/** Snapshots the worker, starts a fresh one and restores it there: the names it restored. */
const restart = Effect.gen(function* () {
  const workers = yield* Workers
  const snapshot = yield* workers.snapshot(session)
  yield* workers.stop(session)
  yield* workers.start(session, yield* Work)
  return { snapshot, restored: yield* workers.restore(session, snapshot.bindings) }
})

/** A busy loop past the limit: the cell is cut (`compute`) with its bindings, and a fresh worker restores them. */
const busyLoopLaw = inWorker({ timeoutMs: 500, graceMs: Option.none() })(
  Effect.gen(function* () {
    const workers = yield* Workers
    yield* workers.evaluate(session, cell("const before = 1"))
    const cut = yield* workers.evaluate(session, cell("let partial = 2; for (;;) {}"))
    expect(cut.cut?.reason).toBe("compute")
    const kept = cut.snapshot?.bindings ?? []
    expect(kept.map((binding) => binding.name)).toEqual(["before", "partial"])
    expect(yield* workers.alive(session)).toBe(false)
    yield* workers.start(session, yield* Work)
    yield* workers.restore(session, kept)
    expect((yield* workers.evaluate(session, cell("before + partial"))).display).toBe("3")
  }),
)

/** A regex that backtracks without end, as a cell runs it: the engine gives up on it after about a second. */
const BACKTRACKS = "/^(a|a?)+$/.test('a'.repeat(44) + 'b')"

/**
 * One regex never yields: under the default limit it ends, answering false; a cut that falls inside it waits for it,
 * and one it holds past the host's grace (200 ms here) meets the host's stall path, which kills the worker as it
 * kills Bun's.
 */
const regexLaw = Effect.andThen(
  inWorker(DEFAULT)(Effect.map(shows(BACKTRACKS), (shown) => expect(shown).toBe("false"))),
  inWorker({ timeoutMs: 500, graceMs: Option.some(200) })(
    Effect.gen(function* () {
      const workers = yield* Workers
      yield* workers.evaluate(session, cell("const before = 1"))
      const lost = yield* Effect.flip(workers.evaluate(session, cell(`let partial = 2; ${BACKTRACKS}`)))
      expect(lost._tag).toBe("WorkerLost")
      expect(lost.message).toContain("0.5 s of compute; the worker was killed and its state since the last call is lost")
      expect(yield* workers.alive(session)).toBe(false)
    }),
  ),
)

/** Each sentence, as pinned, and the check that shows the engine does what it says. */
const PINS = {
  opening: {
    words: "Run JavaScript in a persistent kernel: one psychoscript worker process for this session; TypeScript types are stripped before the code runs.",
    check: inWorker(DEFAULT)(Effect.map(shows("const n: number = 2; interface Shape { side: number }; (n as number) * 2"), (shown) => expect(shown).toBe("4"))),
  },
  persists: {
    words: "What persists: top-level bindings (let, const, var, function, class) and names assigned without a declaration stay defined for the next kernel call in this session.",
    check: inWorker(DEFAULT)(
        Effect.gen(function* () {
          yield* shows("let a = 1; const b = 2; var c = 3; function d() { return 4 }; class E { f = 5 }; g = 6")
          expect(yield* shows("[a, b, c, d(), new E().f, g].join(' ')")).toBe("1 2 3 4 5 6")
        }),
      ),
  },
  restart: {
    words: "They also survive a kernel restart as they were, alive: closures, class instances, generators, promises, timers and tool handles come back.",
    check: inWorker(DEFAULT)(
        Effect.gen(function* () {
          const shell: Cell["call"] = (_name, input) =>
            Effect.succeed<Json>({ id: "sh_1", state: Option.match(actedOf(input), { onNone: () => "running", onSome: () => "exited" }), runtimeMs: 1, output: "", next: 0, truncated: false })
          const tools = [{ id: "shell", description: "runs commands" }]
          const run = (source: string) => Workers.use((workers) => workers.evaluate(session, cell(source, tools, shell)))
          yield* run(`let n = 0; const inc = () => ++n; inc()
            class Acc { k = 1; get twice() { return this.k * 2 } }; const acc = new Acc()
            function* gen() { yield 1; yield 2 }; const g = gen(); g.next()
            const later = Promise.resolve(7); const timer = new Promise((r) => setTimeout(() => r("rang"), 100))
            const sh = await tools.shell({ command: "x" })`)
          const { snapshot } = yield* restart
          expect(snapshot.omitted).toEqual([])
          expect((yield* run("[inc(), acc.twice, acc instanceof Acc, g.next().value, await later, await timer, (await sh.wait()).state].join(' ')")).display).toBe("2 2 true 2 7 rang exited")
        }),
      ),
  },
  dead: {
    words: "A fetch Response, a stream read from one, and a call still in flight do not; the result names each binding that would come back dead, and why.",
    check: inWorker(DEFAULT)(
        Effect.gen(function* () {
          yield* shows("const resp = await fetch('data:text/plain,hi'); const reader = (await fetch('data:text/plain,hi')).body.getReader(); const read = () => resp.text(); const kept = 1")
          const { snapshot } = yield* restart
          expect(snapshot.omitted).toEqual(
            expect.arrayContaining([
              { name: "reader", reason: "instance of ReadableStreamDefaultReader" },
              { name: "resp", reason: "instance of Response" },
              { name: "read", reason: "uses resp" },
            ]),
          )
          expect(snapshot.omitted).toHaveLength(3)
          expect(yield* shows("kept")).toBe("1")
        }),
      ),
  },
  lost: {
    words: "A tool handle whose work went with its server (a shell's or a call's, at a server restart) is named in the next cell's answer, and its methods then say it was lost, with its id; a subagent's handle still answers.",
    check: inWorker(DEFAULT)(
        Effect.gen(function* () {
          // The server's registry: a restart of the server loses its shells; its subagents' sessions stay.
          let serverWent = false
          const call: Cell["call"] = (name, input) => {
            if (name === "subagent") return Effect.succeed<Json>({ sessionID: "ses_c", status: "running" })
            if (name === "subagents") return Effect.succeed<Json>({ subagents: [{ sessionID: "ses_c", description: "probe", agent: "worker", state: "done", message: "", note: "" }] })
            // A list as the fork's: { shells }, none once the server went; a call on a shell it lost fails in its words.
            if (Option.exists(actedOf(input), (asked) => asked.action === "list"))
              return Effect.succeed<Json>({ shells: [{ id: "sh_1", state: "running", runtimeMs: 1, size: 0, description: "x", command: "x", started: 1, background: true }].filter(() => !serverWent) })
            if (serverWent && Option.isSome(actedOf(input))) return Effect.fail(new CallFailed({ message: "No shell sh_1 in this session. It has none." }))
            return Effect.succeed<Json>({ id: "sh_1", state: "running", runtimeMs: 1, output: "", next: 0, truncated: false })
          }
          const tools = ["shell", "subagent", "subagents"].map((id) => ({ id, description: id }))
          const run = (source: string) => Workers.use((workers) => workers.evaluate(session, cell(source, tools, call)))
          yield* run("const sh = await tools.shell({ command: 'x', background: true }); const sub = await tools.subagent({ agent: 'worker', prompt: 'x' }); const holder = { sh }")
          const { snapshot } = yield* restart
          expect(snapshot.omitted).toEqual([])
          serverWent = true
          const tried = "const tried = async (method) => { try { return (await method()).state } catch (error) { return error.name + ': ' + error.message } }"
          const after = yield* run(`${tried}; [await tried(() => sh.refresh()), await tried(() => sub.refresh())].join(' | ')`)
          expect(after.display).toBe("Error: The handle sh_1 was lost: its server went, and the work it ran with it (No shell sh_1 in this session. It has none.) | done")
          // This cell answers for the handle it found lost and the value that holds it (the subagent's, refreshed, changed
          // too); only the lost ones are named.
          expect([...after.bindings].sort()).toEqual(["holder", "sh", "sub", "tried"])
          const named = yield* Workers.use((workers) => workers.snapshot(session))
          expect(named.omitted).toEqual([
            { name: "sh", reason: "live" },
            { name: "holder", reason: "live" },
          ])
        }),
      ),
  },
  whole: {
    words: `The session is stored whole, up to 12 MiB; past that the result names every binding lost. reset: true starts an empty kernel.`,
    check: inWorker({ timeoutMs: 20_000, graceMs: Option.none() })(
        Effect.gen(function* () {
          yield* shows("const a = new Uint8Array(7 * 1024 * 1024); const b = new Uint8Array(6 * 1024 * 1024); const small = 1")
          const snapshot = yield* Workers.use((workers) => workers.snapshot(session))
          expect({ bindings: snapshot.bindings, omitted: snapshot.omitted }).toEqual({ bindings: [], omitted: ["a", "b", "small"].map((name) => ({ name, reason: "too-large" })) })
        }),
      ),
  },
  imports: {
    words: "Imports: node:fs, node:fs/promises and node:path only; a package or a file cannot be imported.",
    check: inWorker(DEFAULT)(
        Effect.gen(function* () {
          expect(yield* shows('import { join } from "node:path"; import * as fs from "node:fs"; import { readFile } from "node:fs/promises"; [join("a", "b"), typeof fs.existsSync, typeof readFile].join(" ")')).toBe(
            "a/b function function",
          )
          expect(yield* shows('import { Effect } from "effect"')).toStartWith('Error: Cannot import "effect"')
          expect(yield* shows('import x from "./x.ts"')).toStartWith("Error: Cannot import")
        }),
      ),
  },
  language: {
    words:
      "Not in this language: circular values (an object that holds itself, or an array that holds itself, throws), Proxy, Reflect, #private class members, Symbol(), Intl, and typed arrays other than Uint8Array.",
    check: inWorker(DEFAULT)(
        Effect.gen(function* () {
          expect(yield* shows("const o = {}; o.self = o")).toContain("circular value")
          expect(yield* shows("const l = []; l.push(l)")).toContain("circular value")
          expect(yield* shows("new Proxy({}, {})")).toBe("ReferenceError: Unknown identifier 'Proxy'.")
          expect(yield* shows("Reflect.ownKeys({})")).toBe("ReferenceError: Unknown identifier 'Reflect'.")
          expect(yield* shows("class V { #k = 1 }")).toContain("Private class members (#name) are not supported")
          expect(yield* shows("Symbol('s')")).toContain("Symbol is not callable")
          expect(yield* shows("new Intl.NumberFormat()")).toBe("ReferenceError: Unknown identifier 'Intl'.")
          expect(yield* shows("new Float64Array(1)")).toBe("ReferenceError: Unknown identifier 'Float64Array'.")
          expect(yield* shows("new Uint8Array([1, 2]).length")).toBe("2")
        }),
      ),
  },
  timers: {
    words: "Timers fire whether a cell runs or not: a timer a cell leaves runs on after the cell answers, and its end wakes the session.",
    check: inWorker(DEFAULT)(
        Effect.gen(function* () {
          // Due at once, after the cell's top level: it rings in the cell's continuation, with no cell open.
          expect(yield* shows("let fired = 0; const rung = new Promise((r) => setTimeout(() => { fired++; r() }, 0)); fired")).toBe("0")
          expect(yield* shows("await rung; fired")).toBe("1")
        }),
      ),
  },
  continuation: {
    words: `A cell answers when its top level ends: work it started and did not await (a promise, an async function and its tool calls) runs on as its continuation, a handle its answer names, and its end wakes the session with what it printed. At most ${MAX_CONTINUATIONS} run at once; a cell that would leave one more is refused, its work stopped.`,
    check: inWorker(DEFAULT)(
      Effect.gen(function* () {
        const told: Array<string> = []
        const ended = yield* Deferred.make<ContinuationEnd>()
        const echo: Cell["call"] = (_name, input) => Effect.as(Effect.sleep(100), input)
        const hooks: Cell["continuation"] = {
          opened: (handle) => Effect.sync(() => void told.push(handle)).pipe(Effect.as(true)),
          ended: (end) => Deferred.succeed(ended, end).pipe(Effect.asVoid),
        }
        const left = yield* Workers.use((workers) =>
          workers.evaluate(session, { ...cell("(async () => { const got = await tools.echo({ n: 1 }); console.log('got', got.n) })(); 'answered'", [{ id: "echo", description: "echo" }], echo), continuation: hooks }),
        )
        expect(left.display).toBe("answered")
        expect(left.kept).toEqual([{ name: "continuation", handle: told[0] }])
        const end = yield* Effect.timeoutOption(Deferred.await(ended), 5_000)
        expect(Option.map(end, (each) => ({ ...each, output: each.output.trim() }))).toEqual(Option.some({ handle: told[0] ?? "", outcome: "succeeded", output: "got 1" }))
        for (let index = 0; index < MAX_CONTINUATIONS; index++) yield* shows("setTimeout(() => {}, 20000)")
        expect(yield* shows("setTimeout(() => {}, 20000)")).toContain(`RangeError: This cell left work running, but ${MAX_CONTINUATIONS} continuations already run`)
      }),
    ),
  },
  limit: {
    words: "past it the cell is cut and its bindings are kept, and the kernel restarts.",
    check: busyLoopLaw,
  },
  regex: {
    words:
      "One regular expression runs to its end without yielding (one that backtracks without end gives up after about a second and answers false), so a cut waits for it; a cut it holds too long kills the kernel, and bindings since the last call are lost.",
    check: regexLaw,
  },
}


describe("the psychoscript words: each sentence is the engine's behaviour", () => {
  const told = description({ timeoutMs: 30_000, viewChars: 8_000, engine: "psychoscript" })
  for (const key of Object.keys(PSYCHOSCRIPT_SENTENCES).filter((each): each is keyof typeof PSYCHOSCRIPT_SENTENCES => Object.hasOwn(PINS, each)))
    it.scopedLive(`${key}: "${PINS[key].words.slice(0, 60)}…"`, () =>
      Effect.gen(function* () {
        expect<string>(PSYCHOSCRIPT_SENTENCES[key]).toBe(PINS[key].words)
        expect(told).toContain(PINS[key].words)
        yield* PINS[key].check
      }),
    30_000)
})

describe("the psychoscript limits, through the host", () => {
  it.scopedLive("a busy loop past the compute limit is cut with its bindings kept, and the next worker restores them", () => busyLoopLaw, 30_000)

  it.scopedLive("one regex runs to its end: a cut inside it waits, and one held past the grace kills the worker, its bindings since the last call lost", () => regexLaw, 30_000)

  it.scopedLive("a worker past its memory cap retires with its last snapshot, and the next worker restores it", () =>
    inWorker({ timeoutMs: 20_000, graceMs: Option.none() })(
      Effect.gen(function* () {
        const workers = yield* Workers
        yield* workers.evaluate(session, cell("const small = 1"))
        yield* workers.snapshot(session)
        const tripped = yield* workers.evaluate(session, cell("const hog = []; for (;;) hog.push('x'.repeat(1 << 20) + hog.length)"))
        expect(tripped.ok).toBe(false)
        expect(tripped.display).toContain("grew past 1024 MB; the cell was stopped and the worker retires")
        const last = yield* workers.snapshot(session)
        expect(last.bindings.map((binding) => binding.name)).toEqual(["small"])
        // It retires once its snapshot is sent: the host sees it gone.
        yield* Effect.repeat(workers.alive(session), { until: (alive) => !alive, schedule: Schedule.spaced("20 millis") })
        yield* workers.start(session, yield* Work)
        expect(yield* workers.restore(session, last.bindings)).toEqual(["small"])
        expect((yield* workers.evaluate(session, cell("small"))).display).toBe("1")
      }),
    ), 30_000)

  it.scopedLive("a wait on a tool is not compute: a 1.5 s call under a 0.5 s limit ends", () =>
    inWorker({ timeoutMs: 500, graceMs: Option.none() })(
      Effect.gen(function* () {
        const slow: Cell["call"] = () => Effect.as(Effect.sleep("1500 millis"), { n: 1 } satisfies Json)
        const result = yield* Workers.use((workers) => workers.evaluate(session, cell("(await tools.slow({})).n", [{ id: "slow", description: "slow" }], slow)))
        expect(result).toMatchObject({ ok: true, display: "1" })
      }),
    ), 30_000)

  it.scopedLive("an interrupted cell kills its worker", () =>
    inWorker(DEFAULT)(
      Effect.gen(function* () {
        const workers = yield* Workers
        const hung = yield* Effect.timeoutOrElse(workers.evaluate(session, cell("await tools.never({})", [{ id: "never", description: "never answers" }], () => Effect.never)), {
          duration: "300 millis",
          orElse: () => Effect.succeed("interrupted" as const),
        })
        expect(hung).toBe("interrupted")
        expect(yield* workers.alive(session)).toBe(false)
      }),
    ), 30_000)
})

type ShellState = "running" | "exited"
const STATES = { running: { state: "running" }, exited: { state: "exited", exitCode: 0 } } satisfies Record<ShellState, Json>
const OUTPUTS = new Map([["sh_a", { output: "aa\n", next: 3 }]])
const NO_OUTPUT = { output: "", next: 0 }
const askedOf = Schema.decodeUnknownSync(Schema.Struct({ action: Schema.optionalKey(Schema.String), id: Schema.optionalKey(Schema.String), command: Schema.optionalKey(Schema.String) }))

describe("a restore's shell handles, from one list call", () => {
  /**
   * A shell tool as the fork's answers: a handle per run, `{ shells }` for a list, and "No shell" for a shell it does not
   * know. `known` is the server's registry; `listFails` makes the list call itself fail.
   */
  const shellTool =
    (inputs: Array<Json>, known: Map<string, ShellState>, listFails: () => boolean): Cell["call"] =>
    (_name, input) => {
      inputs.push(input)
      const asked = askedOf(input)
      if (asked.action === "list") {
        if (listFails()) return Effect.fail(new CallFailed({ message: "the list failed" }))
        return Effect.succeed<Json>({
          shells: [...known].map(([id, state]) => ({ id, ...STATES[state], runtimeMs: 1, size: 3, description: id, command: id, started: 1, background: true })),
        })
      }
      const id = Option.getOrElse(Option.fromUndefinedOr(asked.id), () => `sh_${asked.command}`)
      return Option.match(Option.fromUndefinedOr(known.get(id)), {
        onNone: () => Effect.fail(new CallFailed({ message: `No shell ${id} in this session. It has none.` })),
        onSome: (state): Effect.Effect<Json, CallFailed> => {
          if (asked.action === "wait") return Effect.succeed<Json>({ id, ...STATES.exited, runtimeMs: 2, output: "", next: 3, truncated: false })
          return Effect.succeed<Json>({ id, ...STATES[state], runtimeMs: 1, ...Option.getOrElse(Option.fromUndefinedOr(OUTPUTS.get(id)), () => NO_OUTPUT), truncated: false })
        },
      })
    }
  const tools = [{ id: "shell", description: "runs commands" }]
  const start = "const a = await tools.shell({ command: 'a' }); const b = await tools.shell({ command: 'b', background: true }); const c = await tools.shell({ command: 'c', background: true })"
  const tried = "const tried = async (method) => { try { return (await method()).state } catch (error) { return error.name + ': ' + error.message } }"

  it.scopedLive("hydrates N kept handles with one list call and no check: exited as stored data, running live, unknown gone", () =>
    inWorker(DEFAULT)(
      Effect.gen(function* () {
        const inputs: Array<Json> = []
        const known = new Map<string, ShellState>([["sh_a", "exited"], ["sh_b", "running"], ["sh_c", "running"]])
        const run = (source: string) => Workers.use((workers) => workers.evaluate(session, cell(source, tools, shellTool(inputs, known, () => false))))
        yield* run(start)
        yield* restart
        // The server restarted under the kernel: it no longer knows sh_c.
        known.delete("sh_c")
        inputs.length = 0
        const after = yield* run("[a.state, a.exitCode, a.output, b.state].join(' | ')")
        expect(inputs).toEqual([{ action: "list" }])
        expect(after.display).toBe("exited | 0 | aa\n | running")
        // The gone one is named by this cell's answer, as a handle the server lost.
        expect(after.bindings).toContain("c")
        // The gone one answers from the kernel, without a call; the running one is live again: wait and read work.
        const used = yield* run(`${tried}; [await tried(() => c.refresh()), await tried(() => b.wait(10)), (await a.read({ offset: 0 })).output].join(' | ')`)
        expect(used.display).toBe("Error: The handle sh_c was lost: its server went, and the work it ran with it (No shell sh_c in this session. Its shells: sh_a, sh_b) | exited | aa\n")
        expect(inputs.slice(1)).toEqual([{ action: "wait", id: "sh_b", ms: 10 }, { action: "check", id: "sh_a", offset: 0 }])
      }),
    ), 30_000)

  it.scopedLive("makes no list call when a restore kept no shell handle", () =>
    inWorker(DEFAULT)(
      Effect.gen(function* () {
        const inputs: Array<Json> = []
        const run = (source: string) => Workers.use((workers) => workers.evaluate(session, cell(source, tools, shellTool(inputs, new Map(), () => false))))
        yield* run("const kept = 1")
        yield* restart
        expect((yield* run("kept")).display).toBe("1")
        expect(inputs).toEqual([])
      }),
    ), 30_000)

  it.scopedLive("keeps the handles, not lost, when the list call fails: each builds itself again by its own check at its first use", () =>
    inWorker(DEFAULT)(
      Effect.gen(function* () {
        const inputs: Array<Json> = []
        let listFails = false
        const known = new Map<string, ShellState>([["sh_a", "exited"], ["sh_b", "running"], ["sh_c", "running"]])
        const run = (source: string) => Workers.use((workers) => workers.evaluate(session, cell(source, tools, shellTool(inputs, known, () => listFails))))
        yield* run(start)
        yield* restart
        listFails = true
        inputs.length = 0
        const after = yield* run(`${tried}; [b.state, await tried(() => b.refresh())].join(' | ')`)
        expect(after.display).toBe("running | running")
        // Not lost: b is named only as its refresh changed it.
        expect([...after.bindings].sort()).toEqual(["b", "tried"])
        // Its first use asks the list once more, which is no look, before its own check.
        expect(inputs).toEqual([{ action: "list" }, { action: "list" }, { action: "check", id: "sh_b" }, { action: "check", id: "sh_b" }])
      }),
    ), 30_000)
})
