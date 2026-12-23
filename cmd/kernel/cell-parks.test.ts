// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports run the psychoscript worker
// A psychoscript cell that runs on outlives its worker (mods/kernel/CELL-OUTLIVES-TURN.md (d)): a stop of the worker
// under a living plugin parks it, the next worker resumes it where it stood, and no call or line of it runs twice.
// Through the kernel tool on real workers, the wakes' registry stood in. A plugin's or server's stop is
// cell-outlives-turn.test.ts's.
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Array as Arr, Deferred, Effect, Formatter, Option, Schedule, Schema } from "effect"
import type { Json } from "@dotfiles/opencode-kernel/frame"
import type { Workers } from "@dotfiles/opencode-kernel/service"
import { KernelSessionId } from "@dotfiles/opencode-kernel/session"
import { type Listed, standInRegistry, start, toolFailure } from "./host.fixture.ts"

interface Settled { readonly id: string; readonly outcome: string; readonly value?: Json }
const SESSION = KernelSessionId.make("ses_1")

/** A psychoscript kernel whose cells run on past 200 ms, its tools' log, its settles, and its workers' starts. */
const kernelOf = (options: { readonly idleMs?: number } = {}) =>
  Effect.gen(function* () {
    const inner = yield* standInRegistry
    const settles: Array<Settled> = []
    const log: Array<string> = []
    let resting = false
    let starts = 0
    let failing = false
    let own: Option.Option<Workers["Service"]> = Option.none()
    const gates = new Map<string, Deferred.Deferred<void>>()
    const gate = (name: string) =>
      Option.getOrElse(Option.fromUndefinedOr(gates.get(name)), () => {
        const made = Deferred.makeUnsafe<void>()
        gates.set(name, made)
        return made
      })
    const settle: (ask: Settled) => Effect.Effect<unknown> = Object.assign({}, inner.client).settle
    const registry = { readings: inner.readings, client: Object.assign({}, inner.client, { settle: (ask: Settled) => Effect.andThen(Effect.sync(() => void settles.push(ask)), settle(ask)) }) }
    const input = Schema.Struct({ name: Schema.String })
    const slow: Listed = {
      id: "slow",
      description: "slow",
      input,
      execute: (asked: { readonly name: string }) =>
        Effect.sync(() => void log.push(`slow ${asked.name}`)).pipe(Effect.andThen(Deferred.await(gate(asked.name))), Effect.as({ content: `${asked.name} answered` })),
    }
    const mark: Listed = {
      id: "mark",
      description: "mark",
      input,
      execute: (asked: { readonly name: string }) =>
        Effect.when(Effect.fail(toolFailure("the rest is on")), Effect.sync(() => resting)).pipe(Effect.andThen(Effect.sync(() => void log.push(`mark ${asked.name}`))), Effect.as({ content: "marked" })),
    }
    const { call, deleteSession } = yield* start(
      { engine: "psychoscript", waitMs: 200, ...options },
      {
        tools: [slow, mark],
        registry,
        workers: (made) => {
          own = Option.some(made)
          return {
            ...made,
            start: (session, directory) =>
              Effect.suspend(() => {
                starts += 1
                return made.start(session, Option.getOrElse(Option.liftPredicate("/nonexistent/kernel-parks", () => failing), () => directory))
              }),
          }
        },
      },
    )
    const workers = <A, E>(use: (made: Workers["Service"]) => Effect.Effect<A, E>) => Effect.suspend(() => Effect.flatMap(Effect.fromOption(own), use))
    return {
      settles,
      log,
      deleteSession,
      starts: () => starts,
      rest: () => void (resting = true),
      failStarts: () => void (failing = true),
      alive: workers((made) => made.alive(SESSION)),
      /** A planned stop of the session's worker, the plugin living on. */
      stop: workers((made) => made.stop(SESSION)),
      release: (name: string) => Deferred.succeed(gate(name), void 0),
      read: (code: string) => Effect.catch(call(code), (error) => Effect.succeed(error.message)),
    }
  })

const within = (done: () => boolean, ms = 5_000) =>
  Effect.map(Effect.timeoutOption(Effect.repeat(Effect.sync(done), { schedule: Schedule.spaced(25), until: (ok) => ok }), ms), Option.isSome)
const cellOf = (answer: string) => Option.getOrElse(Arr.head([...answer.matchAll(/cont_\w+/g)].map(([id]) => id)), () => "")
const saidOf = (each: Option.Option<Settled>) => Formatter.formatJson(Option.getOrUndefined(Option.map(each, (settled) => settled.value)))

const REST = "console.log('early')\nconst got = await tools.slow({ name: 'a' })\nawait tools.mark({ name: 'two' })\nconst last = await tools.slow({ name: 'b' })\nawait tools.mark({ name: 'three' })\nconsole.log('after ' + got + ' ' + last)"
/** Work that ends its worker once `c` answers, no other cell open: it moved, so it is lost with it. */
const CRASH = "(async () => { await tools.slow({ name: 'c' }); process.exit(3) })(); 'left'"
const count = (log: ReadonlyArray<string>, each: string) => log.filter((one) => one === each).length

describe("a psychoscript cell whose worker ends under it", () => {
  it.scopedLive("a planned stop parks it past a line it ran since its answer; the kernel starts one worker, which resumes it: no call or line twice, one wake", () =>
    Effect.gen(function* () {
      const { read, release, stop, starts, log, settles } = yield* kernelOf()
      const cell = cellOf(yield* read(REST))
      yield* release("a")
      expect(yield* within(() => log.includes("slow b"))).toBe(true)
      yield* stop
      // The call answers while no worker runs, or as the next one starts: the cell hears it there.
      yield* release("b")
      expect(yield* within(() => settles.length > 0)).toBe(true)
      expect(log).toEqual(["slow a", "mark two", "slow b", "mark three"])
      expect(starts()).toBe(2)
      expect(settles.map((each) => [each.id, each.outcome])).toEqual([[cell, "succeeded"]])
      expect(saidOf(Arr.head(settles))).toContain("after a answered b answered")
      expect(saidOf(Arr.head(settles))).not.toContain("early")
      expect(yield* read("got + ', ' + last")).toContain("a answered, b answered")
    }), 30_000)

  it.scopedLive("what it printed between its answer and the stop is in its wake, once", () =>
    Effect.gen(function* () {
      const { read, release, stop, log, settles } = yield* kernelOf()
      yield* read("await tools.slow({ name: 'a' })\nconsole.log('between')\nawait tools.slow({ name: 'b' })\nconsole.log('last')")
      yield* release("a")
      expect(yield* within(() => log.includes("slow b"))).toBe(true)
      yield* stop
      yield* release("b")
      expect(yield* within(() => settles.length > 0)).toBe(true)
      expect(saidOf(Arr.head(settles)).match(/between|last/g)).toEqual(["between", "last"])
    }), 30_000)

  it.scopedLive("stopped again and again, each stop planned, it still ends once", () =>
    Effect.gen(function* () {
      const { read, release, stop, starts, alive, log, settles } = yield* kernelOf()
      yield* read(REST)
      for (const already of [1, 2, 3]) {
        yield* stop
        expect(yield* within(() => starts() === already + 1)).toBe(true)
        expect(yield* Effect.repeat(alive, { schedule: Schedule.spaced(25), until: (up) => up, times: 200 })).toBe(true)
        expect(yield* within(() => settles.length > 0, 300)).toBe(false)
      }
      yield* release("a")
      yield* release("b")
      expect(yield* within(() => settles.length > 0)).toBe(true)
      expect(log).toEqual(["slow a", "mark two", "slow b", "mark three"])
      expect(settles.map((each) => each.outcome)).toEqual(["succeeded"])
    }), 30_000)

  it.scopedLive("a crash with the turn over: one that has not moved since the save is resumed by a worker the kernel starts, and wakes once", () =>
    Effect.gen(function* () {
      const { read, release, starts, log, settles } = yield* kernelOf()
      yield* read(CRASH)
      const cell = cellOf(yield* read(REST))
      yield* release("c")
      expect(yield* within(() => starts() === 2)).toBe(true)
      yield* release("a")
      yield* release("b")
      expect(yield* within(() => settles.some((each) => each.id === cell))).toBe(true)
      expect(log.filter((each) => each !== "slow c")).toEqual(["slow a", "mark two", "slow b", "mark three"])
      expect(settles.filter((each) => each.id === cell).map((each) => each.outcome)).toEqual(["succeeded"])
      expect(starts()).toBe(2)
    }), 30_000)

  it.scopedLive("a crash twice, the cell not moved and no cell run between: it is told lost once, with its lines, and no third worker starts", () =>
    Effect.gen(function* () {
      const { read, release, starts, alive, log, settles } = yield* kernelOf()
      // The timer, long due when the next worker resumes it, ends that one too.
      const cell = cellOf(yield* read("setTimeout(() => process.exit(3), 1_000); await tools.slow({ name: 'a' })\nawait tools.mark({ name: 'two' })"))
      expect(yield* within(() => starts() === 2)).toBe(true)
      yield* Effect.repeat(alive, { schedule: Schedule.spaced(25), until: (up) => !up, times: 200 })
      yield* release("a")
      expect(yield* within(() => settles.length > 0)).toBe(true)
      expect(yield* within(() => settles.length > 1 || starts() > 2, 500)).toBe(false)
      expect(settles.map((each) => [each.id, each.outcome])).toEqual([[cell, "lost"]])
      expect(saidOf(Arr.head(settles))).toContain("line 2 did not run")
      expect(log).toEqual(["slow a"])
      expect(starts()).toBe(2)
      expect(yield* read("'next'")).toContain("next")
    }), 30_000)

  it.scopedLive("a crash while the session has an open call: the cell is resumed by the one worker that follows it", () =>
    Effect.gen(function* () {
      const { read, release, starts, log, settles } = yield* kernelOf()
      const cell = cellOf(yield* read(REST))
      const [, next] = yield* Effect.all([read("process.exit(3)"), Effect.delay(read("'next'"), 20)], { concurrency: 2 })
      expect(next).toContain("next")
      yield* release("a")
      yield* release("b")
      expect(yield* within(() => settles.length > 0)).toBe(true)
      expect(settles.map((each) => [each.id, each.outcome])).toEqual([[cell, "succeeded"]])
      expect(log).toEqual(["slow a", "mark two", "slow b", "mark three"])
      expect(starts()).toBe(2)
    }), 30_000)

  it.scopedLive("a crash after it moved: never resumed from the older save, told lost once with its lines and its call's answer", () =>
    Effect.gen(function* () {
      const { read, release, log, settles } = yield* kernelOf()
      yield* read(CRASH)
      const cell = cellOf(yield* read(REST))
      yield* release("a")
      expect(yield* within(() => log.includes("slow b"))).toBe(true)
      yield* release("c")
      // The crash told: the cell that ended the worker is lost with it, at once.
      expect(yield* within(() => settles.length === 1)).toBe(true)
      yield* release("b")
      expect(yield* within(() => settles.some((each) => each.id === cell))).toBe(true)
      expect(yield* within(() => settles.length > 2, 300)).toBe(false)
      const mine = settles.filter((each) => each.id === cell)
      expect(mine.map((each) => each.outcome)).toEqual(["lost"])
      expect(saidOf(Arr.head(mine))).toContain("stopped in line 4 (tools.slow), which may have run in part; lines 5 to 6 did not run; not saved when it stopped, so each holds what the last save has: got, last; the call answered: b answered")
      expect(count(log, "mark two")).toBe(1)
      expect(log).not.toContain("mark three")
    }), 30_000)

  it.scopedLive("a worker that cannot be started for it ends it as lost, once", () =>
    Effect.gen(function* () {
      const { read, release, stop, failStarts, settles } = yield* kernelOf()
      const cell = cellOf(yield* read(REST))
      failStarts()
      yield* stop
      yield* release("a")
      expect(yield* within(() => settles.length > 0)).toBe(true)
      expect(yield* within(() => settles.length > 1, 300)).toBe(false)
      expect(settles.map((each) => [each.id, each.outcome])).toEqual([[cell, "lost"]])
    }), 30_000)

  it.scopedLive("the worker started for it stops once it sits idle, as any does", () =>
    Effect.gen(function* () {
      const { read, release, stop, alive, settles } = yield* kernelOf({ idleMs: 200 })
      yield* read(REST)
      yield* stop
      yield* release("a")
      expect(yield* within(() => settles.length > 0, 600)).toBe(false)
      expect(yield* alive).toBe(true)
      yield* release("b")
      expect(yield* within(() => settles.length > 0)).toBe(true)
      expect(yield* Effect.repeat(alive, { schedule: Schedule.spaced(25), until: (up) => !up, times: 100 })).toBe(false)
    }), 30_000)

  it.scopedLive("a tool that refuses by then refuses the resumed cell's call, which fails it as it would any cell", () =>
    Effect.gen(function* () {
      const { read, release, stop, rest, log, settles } = yield* kernelOf()
      yield* read(REST)
      yield* stop
      rest()
      yield* release("a")
      expect(yield* within(() => settles.length > 0)).toBe(true)
      expect(settles.map((each) => each.outcome)).toEqual(["failed"])
      expect(saidOf(Arr.head(settles))).toContain("the rest is on")
      expect(log).toEqual(["slow a"])
    }), 30_000)

  it.scopedLive("a cancel reaches a resumed cell, and a deleted session's ends untold with no worker started for it", () =>
    Effect.gen(function* () {
      const { read, release, stop, starts, deleteSession, log, settles } = yield* kernelOf()
      const cell = cellOf(yield* read(REST))
      yield* stop
      expect(yield* read(`JSON.stringify(await tools.handles.cancel("${cell}"))`)).toContain("lines 3 to 6 did not run")
      yield* release("a")
      yield* read("await tools.slow({ name: 'd' })\nawait tools.mark({ name: 'four' })")
      const before = starts()
      yield* deleteSession(SESSION)
      yield* release("d")
      expect(yield* within(() => settles.length > 0 || starts() > before, 500)).toBe(false)
      expect(starts()).toBe(before)
      expect(log).toEqual(["slow a", "slow d"])
      expect(settles).toEqual([])
    }), 30_000)
})
