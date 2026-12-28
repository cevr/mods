// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports run the psychoscript worker
// What a cell sets after its turn is saved as the cell ends (mods/kernel/CELL-OUTLIVES-TURN.md, "The save at a cell's
// end"; its model: mods/kernel/CellEndSaves.tla): the worker's idle stop or the plugin's end, with no cell run between,
// loses none of it unsaid. Through the kernel tool on a real worker of each engine, the wakes' registry stood in.
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Array as Arr, Clock, Deferred, Effect, Exit, Fiber, Formatter, Option, Schema, Scope } from "effect"
import type { Json } from "@dotfiles/opencode-kernel/frame"
import type { Workers } from "@dotfiles/opencode-kernel/service"
import { KernelSessionId } from "@dotfiles/opencode-kernel/session"
import { keptScratch, type Listed, standInRegistry, start } from "./host.fixture.ts"
import { heldClock, outlasting, until, untilEffect } from "./held-clock.fixture.ts"

interface Settled { readonly id: string; readonly outcome: string; readonly value?: Json }
const SESSION = KernelSessionId.make("ses_1")
/** A cell's wait and the idle stop, on each kernel's held clock: passed by the test, never by a slow machine. */
const WAIT_MS = 200
const IDLE_MS = 60_000
/** The time a plugin that ends gives a save (model.ts `END_SAVE_MS`). */
const END_SAVE_MS = 1_000

/** One server's storage, which outlives its plugin, and what its registry was told. */
const store = Effect.gen(function* () {
  const inner = yield* standInRegistry
  const settles: Array<Settled> = []
  const own: { readonly settle: (ask: Settled) => Effect.Effect<unknown> } = Object.assign({}, inner.client)
  const registry = { readings: inner.readings, client: Object.assign({}, inner.client, { settle: (ask: Settled) => Effect.andThen(Effect.sync(() => void settles.push(ask)), own.settle(ask)) }) }
  return { registry, settles, stored: new Map<string, Json>(), entries: new Map<string, Json>(), kept: yield* keptScratch }
})

/** A kernel on `from`'s storage and a held clock; `slow` answers once released. */
const kernelOn = (engine: "bun" | "psychoscript", from: Effect.Success<typeof store>, slowSave: Effect.Effect<void> = Effect.void) =>
  Effect.gen(function* () {
    const held = yield* heldClock
    const onHeld = Effect.provideService(Clock.Clock, held.clock)
    let waiting = 0
    const gates = new Map<string, Deferred.Deferred<void>>()
    const gate = (name: string) =>
      Option.getOrElse(Option.fromUndefinedOr(gates.get(name)), () => {
        const made = Deferred.makeUnsafe<void>()
        gates.set(name, made)
        return made
      })
    const slow: Listed = {
      id: "slow",
      description: "slow",
      input: Schema.Struct({ name: Schema.String }),
      execute: (asked: { readonly name: string }) => Effect.sync(() => void (waiting += 1)).pipe(Effect.andThen(Deferred.await(gate(asked.name))), Effect.as({ content: `${asked.name} answered` })),
    }
    let own: Option.Option<Workers["Service"]> = Option.none()
    let snapshots = 0
    const { call } = yield* start(
      { engine, waitMs: WAIT_MS, idleMs: IDLE_MS },
      {
        tools: [slow],
        registry: from.registry,
        workers: (made) => {
          own = Option.some(made)
          return { ...made, snapshot: (session, waitMs) => Effect.suspend(() => {
            snapshots += 1
            // The first is the cell's at its bound; the next is the one its end asks for.
            return Effect.andThen(Effect.when(slowSave, Effect.succeed(snapshots > 1)), made.snapshot(session, waitMs))
          }) }
        },
      },
      from.stored,
      from.entries,
      Option.some(from.kept),
    ).pipe(onHeld)
    const read = (code: string) => Effect.catch(call(code), (error) => Effect.succeed(error.message)).pipe(onHeld)
    return {
      held,
      waiting: () => waiting,
      read,
      /** Runs a cell that comes to stand in a `slow` call, and spends its wait there: its answer so far, the cell running on. */
      runsOn: (code: string) =>
        Effect.suspend(() => {
          const before = waiting
          return outlasting(held, WAIT_MS, () => waiting > before, read(code))
        }),
      release: (name: string) => Deferred.succeed(gate(name), void 0),
      alive: Effect.suspend(() => Option.match(own, { onNone: () => Effect.succeed(false), onSome: (made) => made.alive(SESSION) })),
      snapshots: () => snapshots,
    }
  })

const told = (settles: ReadonlyArray<Settled>) => until(() => settles.length > 0)
const saidOf = (settles: ReadonlyArray<Settled>) => Formatter.formatJson(settles.map((each) => each.value))
const cellOf = (answer: string) => Option.getOrElse(Arr.head([...answer.matchAll(/cont_\w+/g)].map(([id]) => id)), () => "")

/** How long the slow save that lands takes. */
const SAVE_MS = 50

/** Sets a name in its turn, then a value, a rebound name, a function and a live object past it. */
const CELL = [
  "const inturn = 2; let twice = 'first'",
  "const f = await tools.slow({ name: 'a' })",
  "const g = f + '!'; twice = 'second'; function shout() { return g + '?' }",
  "const live = await fetch('data:text/plain,hi')",
  "console.log('ended', g)",
].join("\n")
const KEPT = "JSON.stringify([inturn, twice, f, g, shout()])"
const VALUES = '[2,"second","a answered","a answered!","a answered!?"]'
const NAMED = /not kept across restarts: live \(/g

describe.each(["bun", "psychoscript"] as const)("what a cell sets after its turn (%s)", (engine) => {
  it.scopedLive("is there for the next cell after an idle stop, and after a service restart, no cell run between; a live object is named in the cell's letter, once", () =>
    Effect.gen(function* () {
      for (const stop of ["idle stop", "service restart"] as const) {
        const from = yield* store
        const first = yield* Scope.make()
        const before = yield* kernelOn(engine, from).pipe(Effect.provideService(Scope.Scope, first))
        expect(cellOf(yield* before.runsOn(CELL))).not.toBe("")
        yield* before.release("a")
        yield* told(from.settles)
        expect(from.settles.map((each) => each.outcome)).toEqual(["succeeded"])
        expect(saidOf(from.settles)).toContain("ended a answered!")
        if (stop === "idle stop") {
          yield* before.held.spend(IDLE_MS)
          yield* untilEffect(Effect.map(before.alive, (up) => !up))
          expect([stop, yield* before.read(KEPT)]).toEqual([stop, expect.stringContaining(VALUES)])
        }
        yield* Scope.close(first, Exit.void)
        if (stop === "service restart") {
          const after = yield* kernelOn(engine, from)
          expect([stop, yield* after.read(KEPT)]).toEqual([stop, expect.stringContaining(VALUES)])
        }
        expect([stop, saidOf(from.settles).match(NAMED)?.length]).toEqual([stop, 1])
        expect(from.settles.length).toBe(1)
      }
    }), 60_000)

  it.scopedLive("is there after a restart when the cell failed past its bound", () =>
    Effect.gen(function* () {
      const from = yield* store
      const first = yield* Scope.make()
      const before = yield* kernelOn(engine, from).pipe(Effect.provideService(Scope.Scope, first))
      yield* before.runsOn("const f = await tools.slow({ name: 'a' })\nthrow new Error('broke')\nvar unreached = 1")
      yield* before.release("a")
      yield* told(from.settles)
      expect(from.settles.map((each) => each.outcome)).toEqual(["failed"])
      yield* Scope.close(first, Exit.void)
      const after = yield* kernelOn(engine, from)
      expect(yield* after.read("f")).toContain("a answered")
    }), 60_000)

  it.scopedLive("is saved by the open cell's own save when it ends beside one, told at once, and what cannot be kept is named in that cell's answer", () =>
    Effect.gen(function* () {
      const from = yield* store
      const first = yield* Scope.make()
      const before = yield* kernelOn(engine, from).pipe(Effect.provideService(Scope.Scope, first))
      yield* before.runsOn(CELL)
      const waiting = before.waiting()
      const open = yield* Effect.forkScoped(before.read("await tools.slow({ name: 'b' }); 'other'"))
      yield* until(() => before.waiting() > waiting)
      yield* before.release("a")
      yield* told(from.settles)
      yield* before.release("b")
      const answer = yield* Fiber.join(open)
      expect((saidOf(from.settles) + answer).match(NAMED)?.length).toBe(1)
      yield* Scope.close(first, Exit.void)
      const after = yield* kernelOn(engine, from)
      expect(yield* after.read(KEPT)).toContain(VALUES)
    }), 60_000)

  it.scopedLive("is saved as it stood when the cell is stopped, with no letter; no line of it runs in the next kernel", () =>
    Effect.gen(function* () {
      const from = yield* store
      const first = yield* Scope.make()
      const before = yield* kernelOn(engine, from).pipe(Effect.provideService(Scope.Scope, first))
      const cell = cellOf(yield* before.runsOn("const f = await tools.slow({ name: 'a' })\nawait tools.slow({ name: 'b' })\nglobalThis.later = 1"))
      yield* before.release("a")
      yield* untilEffect(Effect.map(before.read("typeof f"), (seen) => seen.includes("string")))
      const saves = before.snapshots()
      yield* before.read(`await tools.handles.cancel("${cell}")`)
      yield* before.release("b")
      yield* until(() => before.snapshots() > saves)
      yield* Scope.close(first, Exit.void)
      const after = yield* kernelOn(engine, from)
      expect(yield* after.read("JSON.stringify([f, typeof later])")).toContain('["a answered","undefined"]')
      expect(from.settles).toEqual([])
    }), 60_000)

  it.scopedLive("is told once by a plugin that ends as it is saved: with the save when it lands in a moment, else saying that it was not saved", () =>
    Effect.gen(function* () {
      for (const [save, lands] of [[Effect.sleep(SAVE_MS), true], [Effect.never, false]] as const) {
        const from = yield* store
        const first = yield* Scope.make()
        const before = yield* kernelOn(engine, from, save).pipe(Effect.provideService(Scope.Scope, first))
        yield* before.runsOn("const f = await tools.slow({ name: 'a' })\nconsole.log('ended')")
        yield* before.release("a")
        yield* until(() => before.snapshots() > 1)
        expect(from.settles).toEqual([])
        const closing = yield* Effect.forkScoped(Scope.close(first, Exit.void).pipe(Effect.provideService(Clock.Clock, before.held.clock)))
        // The save lands within the plugin's moment, or that moment ends.
        yield* before.held.spend({ true: SAVE_MS, false: END_SAVE_MS }[`${lands}`])
        yield* Fiber.join(closing)
        expect(from.settles.map((each) => each.outcome)).toEqual(["succeeded"])
        expect([lands, saidOf(from.settles).includes("was not saved")]).toEqual([lands, !lands])
        const after = yield* kernelOn(engine, from)
        expect([lands, (yield* after.read("f")).includes("a answered")]).toEqual([lands, lands])
      }
    }), 60_000)
})
