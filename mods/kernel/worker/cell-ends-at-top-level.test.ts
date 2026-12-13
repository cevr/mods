// The law of "a cell ends when its top level ends" (its design model: mods/kernel/CellContinuation.tla):
// on psychoscript a cell's work that its top level did not await runs on as the session's continuation, with no cell
// open; the cell answers when its top level ends; the continuation's end wakes the session once, through the layer's
// `wake`; a restart resumes it or names it lost; a restore carries its pending timers. Bun's engine keeps what it
// does today, pinned beside each law (its own row). Every order is the fake host's, never the wall clock: a wall-time
// bound only stops a test that would hang.
import { describe, expect } from "bun:test"
import { Context, Deferred, Effect, Layer, Schema, Scope } from "effect"
import { it } from "effect-bun-test"
import type { Json } from "../frame.ts"
import { Workers, type Cell } from "../service.ts"
import { KernelSessionId } from "../session.ts"
import { CallFailed } from "../tools.ts"
import * as ProcessWorkers from "./workers.ts"
import { scratch } from "../../../tests/scratch.ts"

class Work extends Context.Service<Work, string>()("test/CellEndsWork") {}
const scratchWork = Effect.map(
  Effect.acquireRelease(Effect.sync(() => scratch("kernel-cell-ends-")), (dir) => Effect.sync(() => dir[Symbol.dispose]())),
  (dir) => dir.path,
)
const session = KernelSessionId.make("ses_cell_ends")

/** How a continuation ended, as the layer's `wake` hears it (the spec's seam: workers.ts `Config.wake`). */
interface End {
  readonly session: string
  readonly handle: string
  readonly outcome: string
  readonly output: string
}
/** What one test saw, in order: the fake host's calls and answers, each cell's end, each wake. */
interface Seen {
  readonly events: Array<string>
  readonly wakes: Array<End>
  readonly woken: Deferred.Deferred<true>
  /** Done by a test once its cell 1 ended: the fake host's `slow` call answers then, or at its `ms` (an engine that holds the cell). */
  readonly release: Deferred.Deferred<true>
}

/** What a cell asks the fake host. */
const Asked = Schema.Struct({ ms: Schema.optionalKey(Schema.Number), n: Schema.optionalKey(Schema.Number), at: Schema.optionalKey(Schema.String) })
const askedOf = Schema.decodeUnknownSync(Asked)

/**
 * The fake host: `slow` answers `{ n }` once the test releases it (`release`, after its cell 1 ended), or at its `ms`
 * when no release comes first (an engine that holds the cell until its calls settle, or a call left in flight across
 * a restart); `mark` records its `at`; each call and answer is an event.
 */
const hostOf =
  (seen: Seen): Cell["call"] =>
  (name, input) =>
    Effect.gen(function* () {
      const asked = askedOf(input)
      const n = asked.n ?? 1
      if (name === "slow") {
        seen.events.push(`slow-start ${n}`)
        yield* Effect.timeoutOption(Deferred.await(seen.release), asked.ms ?? 300)
        seen.events.push(`slow-settled ${n}`)
        const answer: Json = { n }
        return answer
      }
      if (name === "mark") {
        seen.events.push(`mark ${asked.at ?? ""}`)
        const answer: Json = { marked: true }
        return answer
      }
      return yield* Effect.fail(new CallFailed({ message: `no tool ${name}` }))
    })
const listing = ["slow", "mark"].map((id) => ({ id, description: id }))

/** The workers on `program`, with a `wake` that records each continuation's end (spread: a field today's Config lacks). */
const inWorker =
  (program: { readonly program?: string }, seen: Seen, timeoutMs = 5_000) =>
  <A, E>(body: Effect.Effect<A, E, Workers | Work | Scope.Scope>) => {
    const waking = {
      wake: (to: KernelSessionId, end: { readonly handle: string; readonly outcome: string; readonly output: string }) =>
        Effect.andThen(
          Effect.sync(() => {
            seen.events.push(`wake ${end.outcome}`)
            seen.wakes.push({ session: to, handle: end.handle, outcome: end.outcome, output: end.output })
          }),
          Deferred.succeed(seen.woken, true),
        ),
    }
    return Effect.gen(function* () {
      const workers = yield* Workers
      yield* workers.start(session, yield* Work)
      return yield* body
    }).pipe(Effect.provide(Layer.merge(ProcessWorkers.layer({ ...program, timeoutMs, ...waking }), Layer.effect(Work, scratchWork))))
  }

const seenOf = Effect.all({ woken: Deferred.make<true>(), release: Deferred.make<true>() }).pipe(Effect.map(({ woken, release }): Seen => ({ events: [], wakes: [], woken, release })))
/** One cell through the fake host; its end is an event. */
const runOf = (seen: Seen) => (source: string, label: string) =>
  Effect.gen(function* () {
    seen.events.push(`${label} begins`)
    const result = yield* Workers.use((workers) => workers.evaluate(session, { source, tools: listing, call: hostOf(seen) }))
    seen.events.push(`${label} ends`)
    return result
  })
/** Releases the fake host's `slow` calls: the test's cell 1 ended. */
const release = (seen: Seen) => Deferred.succeed(seen.release, true)
/** Waits, with no cell open, for the first wake: at most `ms`, a bound that only stops a test that would hang. */
const idleFor = (seen: Seen, ms: number) => Effect.timeoutOption(Deferred.await(seen.woken), ms)
/** Snapshots the worker, starts a fresh one and restores it there. */
const restart = Effect.gen(function* () {
  const workers = yield* Workers
  const snapshot = yield* workers.snapshot(session)
  yield* workers.stop(session)
  yield* workers.start(session, yield* Work)
  return { snapshot, restored: yield* workers.restore(session, snapshot.bindings) }
})

/** An async function that awaits a call, marks, and answers twice the call's `n`. */
const JOB = "const job = async (n, ms) => { const v = await tools.slow({ ms, n }); await tools.mark({ at: 'after ' + n }); return v.n * 2 }"

/**
 * Each engine's row: psychoscript's is the law; Bun's is what Bun does today (measured at the unit's base), pinned
 * unchanged. Bun already has (d), by name: a restart names its unclonable promise `live` in the snapshot's omitted.
 * It lacks (a) (settled() holds the cell), (b) (its continuation runs between cells, but its tool call is refused
 * as one from a cell that has ended), (c) (no wake) and (e) (pending promises are not carried; named `live`).
 */
/** One engine's expectations, law by law. */
interface Row {
  readonly name: string
  readonly program: { readonly program?: string }
  readonly endsFirst: ReadonlyArray<string>
  readonly between: ReadonlyArray<string>
  readonly read: string
  readonly wakes: number
  readonly waits: string
  readonly omitted: ReadonlyArray<string>
  /** (g) the events after cell 1 ends and before cell 2 begins, and what cell 2 reads of the coroutine. */
  readonly afterTimer: ReadonlyArray<string>
  readonly coroutine: string
  /** (d) resumed: what cell 2 reads of the continuation whose call the host still held across the restart, and the wakes. */
  readonly heldRead: string
  readonly heldWakes: ReadonlyArray<string>
  /** (d) named lost: what cell 2 reads when the call died with the host before, and the wakes of the host after. */
  readonly diedRead: string
  readonly diedWakes: ReadonlyArray<string>
  /** (h) the wakes of a continuation that awaits only a timer, and what it wrote. */
  readonly timerWakes: ReadonlyArray<{ readonly outcome: string; readonly output: string }>
}

const ENGINES: ReadonlyArray<Row> = [
  {
    name: "psychoscript",
    program: { program: ProcessWorkers.PSYCHO_WORKER },
    /** (a) the cell ends before its unawaited call settles. */
    endsFirst: ["cell 1 begins", "slow-start 1", "cell 1 ends", "slow-settled 1"],
    /** (b) the continuation runs with no cell open, before cell 2 begins. */
    between: ["slow-settled 1", "mark after 1", "wake succeeded", "cell 2 begins"],
    /** (b) what cell 2 reads of the continuation. */
    read: "2",
    /** (c) its wakes. */
    wakes: 1,
    /** (e) what the cell after the restore reads of the 2,000 waits, and the names the snapshot omitted. */
    waits: "2000",
    omitted: [],
    /** (g) the timer rings with no cell open, then the call is made, then the session is woken once. */
    afterTimer: ["mark after the timer", "wake succeeded", "cell 2 begins"],
    coroutine: "g done",
    /** (h) one wake, its output with it. */
    timerWakes: [{ outcome: "succeeded", output: "rang" }],
    heldRead: "6",
    heldWakes: ["succeeded"],
    diedRead: "ContinuationLost: The work cell <id> left running was lost at the kernel's restart: it is not run again (its end was told already, or it ran in an earlier kernel)",
    diedWakes: ["lost"],
  },
  {
    name: "bun",
    program: {},
    endsFirst: ["cell 1 begins", "slow-start 1", "slow-settled 1", "cell 1 ends"],
    between: ["cell 2 begins"],
    read: "Uncaught (after an earlier cell ended): Error: A tool call from a cell that has ended\nError: A tool call from a cell that has ended",
    wakes: 0,
    waits: "ReferenceError: waits is not defined",
    omitted: ["waits"],
    /** (g) its timer rings between cells, but the tool call after it is refused as one from a cell that has ended. */
    afterTimer: ["cell 2 begins"],
    coroutine: "Uncaught (after an earlier cell ended): Error: A tool call from a cell that has ended\nError: A tool call from a cell that has ended",
    /** (d) a restart names its unclonable promise `live` in the snapshot's omitted, so cell 2 finds no p3. */
    heldRead: "ReferenceError: p3 is not defined",
    heldWakes: [],
    diedRead: "ReferenceError: p3 is not defined",
    diedWakes: [],
    /** (h) no wake. */
    timerWakes: [],
  },
]

for (const engine of ENGINES)
  describe(`on ${engine.name}: a cell ends when its top level ends`, () => {
    it.scopedLive("(a) a cell that starts a 1.5 s call and does not await it answers before the call settles", () =>
      Effect.gen(function* () {
        const seen = yield* seenOf
        yield* inWorker(engine.program, seen)(
          Effect.gen(function* () {
            const run = runOf(seen)
            const ended = yield* run("const pending = tools.slow({ ms: 1500, n: 1 }); 'started'", "cell 1")
            yield* release(seen)
            expect(ended.display).toBe("started")
            expect(ended.cut).toBeUndefined()
            yield* idleFor(seen, 2_500)
            expect(seen.events.filter((each) => !each.startsWith("wake"))).toEqual([...engine.endsFirst])
          }),
        )
      }), 30_000)

    it.scopedLive("(b) an async function suspended on a call in cell 1 continues when the call settles, with no cell open; cell 2 reads its result", () =>
      Effect.gen(function* () {
        const seen = yield* seenOf
        yield* inWorker(engine.program, seen)(
          Effect.gen(function* () {
            const run = runOf(seen)
            yield* run(`${JOB}; const p1 = job(1, 300); 'started'`, "cell 1")
            yield* release(seen)
            yield* idleFor(seen, 3_000)
            const read = yield* run("await p1", "cell 2")
            expect(read.display).toBe(engine.read)
            const at = seen.events.indexOf("cell 1 ends")
            expect(seen.events.slice(at + 1).filter((each) => each !== "cell 2 ends")).toEqual([...engine.between])
          }),
        )
      }), 30_000)

    it.scopedLive("(c) the continuation's end wakes its session exactly once, with the handle cell 1's answer named", () =>
      Effect.gen(function* () {
        const seen = yield* seenOf
        yield* inWorker(engine.program, seen)(
          Effect.gen(function* () {
            const run = runOf(seen)
            const first = yield* run(`${JOB}; const p1 = job(1, 300); 'started'`, "cell 1")
            yield* release(seen)
            yield* idleFor(seen, 3_000)
            yield* run("await p1", "cell 2")
            yield* run("'one more'", "cell 3")
            // A barrier, not a wait: the worker answers it after every frame it sent before, a second wake included.
            yield* Workers.use((workers) => workers.snapshot(session))
            expect(seen.wakes).toHaveLength(engine.wakes)
            if (engine.wakes === 0) return
            expect(seen.wakes.map((each) => [each.session, each.outcome])).toEqual([[session, "succeeded"]])
            expect((first.kept ?? []).map((each) => each.handle)).toEqual([seen.wakes[0]?.handle])
          }),
        )
      }), 30_000)

    it.scopedLive("(d) resumed: a restart while the continuation's call is in flight hands the call's answer over; the call is made once", () =>
      Effect.gen(function* () {
        const seen = yield* seenOf
        yield* inWorker(engine.program, seen)(
          Effect.gen(function* () {
            const run = runOf(seen)
            yield* run(`${JOB}; const p3 = job(3, 1500); 'started'`, "cell 1")
            yield* restart
            const after = yield* run("let got; try { got = String(await p3) } catch (error) { got = error.name + ': ' + error.message }; got", "cell 2")
            yield* Workers.use((workers) => workers.snapshot(session))
            expect(after.display).toBe(engine.heldRead)
            expect(seen.events.filter((each) => each === "slow-start 3")).toEqual(["slow-start 3"])
            expect(seen.wakes.map((each) => each.outcome)).toEqual([...engine.heldWakes])
          }),
        )
      }), 60_000)

    it.scopedLive("(d) named lost: a restart under a new host, the call dead with the old one, names it lost; the call is never made again", () =>
      Effect.gen(function* () {
        const seen = yield* seenOf
        const snapshot = yield* inWorker(engine.program, seen)(
          Effect.gen(function* () {
            yield* runOf(seen)(`${JOB}; const p3 = job(3, 1500); 'started'`, "cell 1")
            return yield* Workers.use((workers) => workers.snapshot(session))
          }),
        )
        yield* inWorker(engine.program, seen)(
          Effect.gen(function* () {
            yield* Workers.use((workers) => workers.restore(session, snapshot.bindings))
            const after = yield* runOf(seen)("let got; try { got = String(await p3) } catch (error) { got = error.name + ': ' + error.message }; got", "cell 2")
            yield* Workers.use((workers) => workers.snapshot(session))
            // Named, never the engine's "can never settle": the dropped continuation's promise rejects with its loss.
            expect(after.display.replace(/cell c\d+-[0-9a-f]+ /, "cell <id> ")).toBe(engine.diedRead)
            expect(after.display).not.toContain("can never settle")
            expect(seen.events.filter((each) => each === "slow-start 3")).toEqual(["slow-start 3"])
            expect(seen.wakes.map((each) => each.outcome)).toEqual([...engine.diedWakes])
          }),
        )
      }), 60_000)

    it.scopedLive("(i) a stop names a continuation the last snapshot did not carry lost, and wakes once", () =>
      Effect.gen(function* () {
        const seen = yield* seenOf
        yield* inWorker(engine.program, seen)(
          Effect.gen(function* () {
            yield* runOf(seen)(`${JOB}; const p4 = job(4, 1500); 'started'`, "cell 1")
            yield* Workers.use((workers) => workers.stop(session))
            expect(seen.wakes.map((each) => each.outcome)).toEqual([...engine.diedWakes])
          }),
        )
      }), 30_000)

    it.scopedLive("(e) 2,000 pending timers survive a restore: the next cells run", () =>
      Effect.gen(function* () {
        const seen = yield* seenOf
        yield* inWorker(engine.program, seen, 25_000)(
          Effect.gen(function* () {
            const run = runOf(seen)
            const made = yield* run("const waits = []; for (let i = 0; i < 2000; i++) waits.push((async (k) => { await new Promise((r) => setTimeout(r, 1e9)); return k })(i)); waits.length", "cell 1")
            expect(made.display).toBe("2000")
            const { snapshot } = yield* restart
            expect(snapshot.omitted.map((each) => each.name)).toEqual([...engine.omitted])
            expect((yield* run("waits.length", "cell 2")).display).toBe(engine.waits)
            expect((yield* run("'after the restore'", "cell 3")).display).toBe("after the restore")
          }),
        )
      }), 60_000)

    it.scopedLive("(g) a coroutine a cell leaves awaits a timer, then calls a tool: with no cell open the timer rings, the call is made, and the session is woken once", () =>
      Effect.gen(function* () {
        const seen = yield* seenOf
        yield* inWorker(engine.program, seen)(
          Effect.gen(function* () {
            const run = runOf(seen)
            yield* run("const g = (async () => { await new Promise((r) => setTimeout(r, 200)); await tools.mark({ at: 'after the timer' }); return 'g done' })(); 'started'", "cell 1")
            yield* idleFor(seen, 3_000)
            const read = yield* run("let got; try { got = await g } catch (error) { got = error.name + ': ' + error.message }; got", "cell 2")
            const at = seen.events.indexOf("cell 1 ends")
            expect(seen.events.slice(at + 1, seen.events.indexOf("cell 2 begins") + 1)).toEqual([...engine.afterTimer])
            expect(read.display).toBe(engine.coroutine)
            yield* Workers.use((workers) => workers.snapshot(session))
            expect(seen.wakes.map((each) => [each.session, each.outcome])).toEqual(engine.afterTimer.filter((each) => each === "wake succeeded").map(() => [session, "succeeded"]))
          }),
        )
      }), 30_000)

    it.scopedLive("(h) a continuation that awaits only a timer and ends wakes once, its output with the wake", () =>
      Effect.gen(function* () {
        const seen = yield* seenOf
        yield* inWorker(engine.program, seen)(
          Effect.gen(function* () {
            const run = runOf(seen)
            const first = yield* run("const h = (async () => { await new Promise((r) => setTimeout(r, 100)); console.log('rang'); return 1 })(); 'started'", "cell 1")
            expect(first.display).toBe("started")
            yield* idleFor(seen, 3_000)
            yield* run("'next'", "cell 2")
            yield* Workers.use((workers) => workers.snapshot(session))
            expect(seen.wakes.map((each) => ({ outcome: each.outcome, output: each.output.trim() }))).toEqual([...engine.timerWakes])
          }),
        )
      }), 30_000)
  })
