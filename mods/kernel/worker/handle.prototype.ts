// A prototype, not product code: the shape "every tool call is a live handle, awaitable to its value" on the real
// worker process, with fake tools. The handle's host side (run, wait, get, stop) is four fake tools here; the cell's
// side is a prelude the first cell defines. Run: bun mods/kernel/worker/handle.prototype.ts. One JSON line a cell:
// how long the cell held its call (ms, wall), what it showed, and the host round trips it made.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit, Fiber, Option, Scope } from "effect"
import type { Json, Listing } from "../frame.ts"
import { Workers, type Cell } from "../service.ts"
import { KernelSessionId } from "../session.ts"
import { CallFailed } from "../tools.ts"
import * as ProcessWorkers from "./workers.ts"

/** The hold: the most one await of a call holds the cell, scaled from the plan's 10 s. */
const HOLD_MS = 1_000
const session = KernelSessionId.make("ses_prototype")
const listing: ReadonlyArray<Listing> = ["h_run", "h_wait", "h_get", "h_stop"].map((id) => ({ id, description: id + ": the handle's host side.", input: { type: "object" } }))

/** The fake tools a handle runs: instant, 0.5 s, 3 s, never. */
const work = (tool: string): Effect.Effect<Json, CallFailed> => {
  if (tool === "instant") return Effect.succeed("instant value")
  if (tool === "fast") return Effect.sleep(500).pipe(Effect.as("fast value" as Json))
  if (tool === "late") return Effect.sleep(3_000).pipe(Effect.as("late value" as Json))
  if (tool === "slow") return Effect.never
  return Effect.fail(new CallFailed({ message: "no such fake tool: " + tool }))
}

interface Kept {
  readonly id: string
  readonly tool: string
  readonly startedAt: number
  readonly fiber: Fiber.Fiber<Json, CallFailed>
  stopped: boolean
}

const main = Effect.gen(function* () {
  // The calls' own scope: a call outlives the cell that made it.
  const calls = yield* Scope.make()
  const kept = new Map<string, Kept>()
  const count = { trips: 0, stopped: 0 }
  const reading = (each: Kept) => {
    const base = { id: each.id, tool: each.tool, runtimeMs: Math.round(performance.now() - each.startedAt) }
    if (each.stopped) return { ...base, state: "stopped" }
    return Option.match(Option.fromUndefinedOr(each.fiber.pollUnsafe()), {
      onNone: () => ({ ...base, state: "running" }),
      onSome: (exit) => (Exit.isSuccess(exit) ? { ...base, state: "done", value: exit.value } : { ...base, state: "failed", error: String(exit.cause).slice(0, 200) }),
    })
  }
  const found = (input: Json) =>
    Option.fromUndefinedOr(kept.get(String((input as { readonly id?: string }).id))).pipe(
      Option.match({ onNone: () => Effect.fail(new CallFailed({ message: "no such handle" })), onSome: (each) => Effect.succeed(each) }),
    )
  const call: Cell["call"] = (name, input) =>
    Effect.gen(function* () {
      count.trips += 1
      const asked = input as { readonly tool?: string; readonly holdMs?: number; readonly ms?: number }
      if (name === "h_run") {
        const tool = String(asked.tool)
        const fiber = yield* work(tool).pipe(Effect.forkIn(calls))
        const each: Kept = { id: "h_" + (kept.size + 1), tool, startedAt: performance.now(), fiber, stopped: false }
        kept.set(each.id, each)
        // One round trip: the answer is the end when it comes inside the hold, else the handle, still running.
        yield* Fiber.await(fiber).pipe(Effect.timeoutOption(Math.min(asked.holdMs ?? HOLD_MS, HOLD_MS)))
        return reading(each) as Json
      }
      const each = yield* found(input)
      if (name === "h_wait") yield* Fiber.await(each.fiber).pipe(Effect.timeoutOption(Math.min(asked.ms ?? HOLD_MS, HOLD_MS)))
      if (name === "h_stop" && reading(each).state === "running") {
        each.stopped = true
        count.stopped += 1
        yield* Fiber.interrupt(each.fiber).pipe(Effect.forkIn(calls))
      }
      return reading(each) as Json
    })

  const prelude = `
class StillRunning extends Error {
  constructor(handle) {
    super(handle.tool + " → " + handle.id + ": still running after " + HOLD_MS + " ms; it runs on and its end wakes this session")
    this.name = "StillRunning"
    this.handle = handle
  }
}
const HOLD_MS = ${HOLD_MS}
/** A live handle from a reading: its data plain and enumerable, its methods not, each resolving to this handle (the shell handle's way). */
const live = (reading) => {
  const handle = { ...reading }
  const update = async (op, extra) => Object.assign(handle, await tools[op]({ id: handle.id, ...extra }))
  const methods = { wait: (ms) => update("h_wait", { ms: ms ?? HOLD_MS }), refresh: () => update("h_get", {}), stop: () => update("h_stop", {}) }
  for (const [name, method] of Object.entries(methods)) Object.defineProperty(handle, name, { value: method, enumerable: false })
  return handle
}
/** T.<tool>(input): the call, awaitable to its value inside the hold; .handle is its live handle. T.handle(id) builds one again. */
const T = new Proxy({}, {
  get: (_target, tool) => {
    if (tool === "handle") return (id) => tools.h_get({ id }).then(live)
    return (input) => {
      let awaitedInTick = false
      let sent = false
      // After the tick, as the worker's own flush: by then the cell has awaited the call, or has not.
      const first = new Promise((resolve) => setImmediate(resolve)).then(() => {
        sent = true
        return tools.h_run({ tool, input, holdMs: awaitedInTick ? HOLD_MS : 0 })
      }).then(live)
      const value = async (late) => {
        const handle = await first
        if (handle.state === "running" && late) await handle.wait(HOLD_MS)
        if (handle.state === "done") return handle.value
        if (handle.state === "failed") throw new Error(handle.error)
        throw new StillRunning(handle)
      }
      return {
        then: (onValue, onError) => {
          const late = sent
          if (!sent) awaitedInTick = true
          return value(late).then(onValue, onError)
        },
        handle: first,
      }
    }
  },
})
"prelude"`

  const workers = yield* Workers
  const dir = mkdtempSync(join(tmpdir(), "kernel-handle-prototype-"))
  yield* workers.start(session, dir)
  const cell = (label: string, source: string) =>
    Effect.gen(function* () {
      const before = count.trips
      const at = performance.now()
      const exit = yield* Effect.exit(workers.evaluate(session, { source, tools: listing, call }))
      console.log(
        JSON.stringify({
          label,
          heldMs: Math.round(performance.now() - at),
          roundTrips: count.trips - before,
          shows: Exit.isSuccess(exit) ? (exit.value.cut === undefined ? exit.value.display : "CUT " + exit.value.cut.reason) : "LOST",
          kernelAlive: yield* workers.alive(session),
        }),
      )
    })
  yield* cell("the prelude", prelude)
  yield* cell("today's call sites: a value", "const keep = () => 'closure kept'; [await T.instant({}), await T.fast({})]")
  yield* cell("an instant tool: born settled, one round trip", "const born = await T.instant({}).handle; [born.state, born.value]")
  yield* cell("await of a call that never answers: the hold, then the handle; the cell goes on", "let caught; try { await T.slow({}) } catch (error) { caught = error }; [caught.name, caught.message, JSON.stringify(caught.handle), 'the cell went on']")
  yield* cell("the kernel was kept: a closure, and the handle live", "[keep(), (await caught.handle.refresh()).state]")
  yield* cell("the handle is the caller's choice: not awaited, the cell is not held", "const late = await T.late({}).handle; [late.id, late.state]")
  yield* cell("a bounded wait on it", "[(await late.wait(60_000)).state, late.runtimeMs >= 1000]")
  yield* cell("a later cell reads the value", "await new Promise((resolve) => setTimeout(resolve, 2_200)); await late.refresh(); [late.state, late.value]")
  yield* cell("a handle built again from its id, and stopped", "const again = await T.handle(caught.handle.id); await again.stop(); [again.id, again.state]")
  yield* cell("a call awaited later in its cell waits then, bounded", "const pending = T.fast({}); await new Promise((resolve) => setTimeout(resolve, 700)); await pending")
  yield* cell("several at once: each its own outcome, the cell held one hold", "const settled = await Promise.allSettled([T.fast({}), T.slow({}), T.late({})]); settled.map((each) => each.status === 'fulfilled' ? each.value : each.reason.name + ' ' + each.reason.handle.id)")
  console.log(JSON.stringify({ fakeToolsStopped: count.stopped }))
  yield* workers.stop(session)
  rmSync(dir, { recursive: true, force: true })
}).pipe(Effect.scoped, Effect.provide(ProcessWorkers.layer({ timeoutMs: 10_000, waitMs: 20_000 })))

setTimeout(() => {
  console.log(JSON.stringify({ hung: "the prototype did not end within 60 s" }))
  process.exit(2)
}, 60_000)
const exit = await Effect.runPromise(Effect.exit(main))
if (Exit.isFailure(exit)) console.log(JSON.stringify({ failed: String(exit.cause).slice(0, 600) }))
process.exit(0)
