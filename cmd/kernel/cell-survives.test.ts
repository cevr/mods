// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports run the psychoscript worker
// How a cell that runs on is stopped, cancelled or lost (mods/kernel/CELL-OUTLIVES-TURN.md (d), (e)), beside the laws of
// cell-outlives-turn.test.ts: through the kernel tool on a real Bun worker, the wakes' registry stood in.
import { existsSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { it } from "effect-bun-test"
import { Array as Arr, Clock, Deferred, Effect, Fiber, Formatter, Option, Schema } from "effect"
import { lostWords } from "@dotfiles/opencode-kernel/cell-line"
import type { Json } from "@dotfiles/opencode-kernel/frame"
import * as Handles from "@dotfiles/opencode-wake/handle"
import { type Listed, standInRegistry, start, toolFailure } from "./host.fixture.ts"
import { heldClock, outlasting, stayedAway, until } from "./held-clock.fixture.ts"

interface Settled { readonly id: string; readonly outcome: string; readonly value?: Json }
interface Lined { readonly id: string; readonly line: number; readonly call?: string }

/** A cell's wait, its compute limit, and the grace of a worker asked to stop (waiting.ts `GRACE_MS`), on each kernel's held clock. */
const WAIT_MS = 200
const COMPUTE_MS = 3_000
const GRACE_MS = 1_000

/** A kernel on Bun and a held clock, whose cells run on where the test spends their wait; `refused` lines are ones the registry does not store. */
const kernelOf = (refused: ReadonlyArray<number> = []) =>
  Effect.gen(function* () {
    const held = yield* heldClock
    const onHeld = Effect.provideService(Clock.Clock, held.clock)
    const inner = yield* standInRegistry
    const settles: Array<Settled> = []
    const lines: Array<Lined> = []
    const log: Array<string> = []
    let resting = false
    const gates = new Map<string, Deferred.Deferred<void>>()
    const gate = (name: string) =>
      Option.getOrElse(Option.fromUndefinedOr(gates.get(name)), () => {
        const made = Deferred.makeUnsafe<void>()
        gates.set(name, made)
        return made
      })
    const own: { readonly settle: (ask: Settled) => Effect.Effect<unknown>; readonly line: (ask: Lined) => Effect.Effect<unknown> } = Object.assign({}, inner.client)
    const registry = {
      readings: inner.readings,
      client: Object.assign({}, inner.client, {
        settle: (ask: Settled) => Effect.andThen(Effect.sync(() => void settles.push(ask)), own.settle(ask)),
        line: (ask: Lined) =>
          Effect.suspend((): Effect.Effect<unknown> => {
            lines.push(ask)
            log.push(`row ${ask.line}`)
            if (refused.includes(ask.line)) return Effect.succeed({ written: false })
            return own.line(ask)
          }),
      }),
    }
    const input = Schema.Struct({ name: Schema.String })
    const slow: Listed = {
      id: "slow",
      description: "slow",
      input,
      execute: (asked: { readonly name: string }) =>
        Effect.sync(() => void log.push(`slow ${asked.name}`)).pipe(
          Effect.andThen(Deferred.await(gate(asked.name))),
          Effect.onInterrupt(() => Effect.sync(() => void log.push(`stopped ${asked.name}`))),
          Effect.as({ content: `${asked.name} answered` }),
        ),
    }
    const mark: Listed = { id: "mark", description: "mark", input, execute: (asked: { readonly name: string }) => Effect.when(Effect.fail(toolFailure("the rest is on")), Effect.sync(() => resting)).pipe(Effect.andThen(Effect.sync(() => void log.push(`mark ${asked.name}`))), Effect.as({ content: "marked" })) }
    const { call, deleteSession, work } = yield* start({ engine: "bun", waitMs: WAIT_MS, timeoutMs: COMPUTE_MS }, { registry, tools: [slow, mark] }).pipe(onHeld)
    const read = (code: string, reset = false) => Effect.catch(call(code, { reset }), (error) => Effect.succeed(error.message)).pipe(onHeld)
    const slows = () => log.filter((each) => each.startsWith("slow ")).length
    /** Runs a cell that comes to stand in a `slow` call, and spends its wait there: its answer so far, the cell running on. */
    const runsOn = (code: string) =>
      Effect.suspend(() => {
        const before = slows()
        return outlasting(held, WAIT_MS, () => slows() > before, read(code))
      })
    const mine = join(work, "computes")
    /** A line that computes for ever, and whether it does. */
    const busy = { line: `require("node:fs").writeFileSync(${Formatter.formatJson(mine)}, ""); for (;;) {}`, runs: () => existsSync(mine) }
    return { held, busy, runsOn, readings: inner.readings, read, rest: () => void (resting = true), deleteSession: (session: string) => onHeld(deleteSession(session)), settles, lines, log, release: (name: string) => Deferred.succeed(gate(name), void 0) }
  })

const cellOf = (answer: string) => Option.getOrThrow(Arr.head([...answer.matchAll(/cont_\w+/g)].map(([id]) => id)))
const saidOf = (each: Option.Option<Settled>) => Formatter.formatJson(Option.getOrUndefined(Option.map(each, (settled) => settled.value)))
const REST = "await tools.slow({ name: 'a' })\nawait tools.mark({ name: 'one' })\nawait tools.slow({ name: 'b' })\nawait tools.mark({ name: 'two' })"

describe("how a cell that runs on ends early", () => {
  it.scopedLive("each line is on its row before it runs, and the call it then waits on after; an open cell writes none", () =>
    Effect.gen(function* () {
      const { runsOn, read, release, log, lines, settles } = yield* kernelOf()
      yield* read("await tools.mark({ name: 'open' })\nawait tools.mark({ name: 'open' })")
      expect(lines).toEqual([])
      yield* runsOn(REST)
      yield* release("a")
      yield* until(() => lines.some((each) => each.line === 3 && each.call === "tools.slow"))
      yield* release("b")
      yield* until(() => settles.length === 1)
      for (const [line, ran] of [[2, "mark one"], [3, "slow b"], [4, "mark two"]] as const) expect(log.indexOf(`row ${line}`)).toBeLessThan(log.indexOf(ran))
    }), 30_000)

  it.scopedLive("a line that cannot be stored does not run, and the cell's end says so", () =>
    Effect.gen(function* () {
      const { runsOn, read, release, log, settles } = yield* kernelOf([3])
      yield* runsOn(REST)
      yield* release("a")
      yield* until(() => settles.length === 1)
      expect(settles[0]?.outcome).toBe("failed")
      expect(saidOf(Arr.head(settles))).toContain("could not be stored, so it was stopped in line 2")
      expect(saidOf(Arr.head(settles))).toContain("lines 3 to 4 did not run")
      expect(log.filter((each) => !each.startsWith("row"))).toEqual(["slow a", "mark one"])
      expect(yield* read("'alive'")).toContain("alive")
    }), 30_000)

  it.scopedLive("a reset stops the session's running cells with no letter, their calls interrupted, and its answer names the lines not run", () =>
    Effect.gen(function* () {
      const { runsOn, read, release, log, settles } = yield* kernelOf()
      const cell = cellOf(yield* runsOn(REST))
      const answer = yield* read("'fresh'", true)
      expect(answer).toContain(`[running cell ${cell} stopped in line 1 (tools.slow), which may have run in part; lines 2 to 4 did not run]`)
      yield* until(() => log.includes("stopped a"))
      yield* release("a")
      expect(yield* stayedAway(() => settles.length > 0)).toBe(true)
      expect(log).not.toContain("mark one")
    }), 30_000)

  it.scopedLive("a cancel interrupts the cell's call, starts no line after it, and tells the cell that asked which lines did not run", () =>
    Effect.gen(function* () {
      const { runsOn, read, release, log, settles, readings } = yield* kernelOf()
      const cell = cellOf(yield* runsOn(REST))
      const answer = yield* read(`JSON.stringify(await tools.handles.cancel("${cell}"))`)
      expect(answer).toContain("stopped in line 1 (tools.slow), which may have run in part; lines 2 to 4 did not run")
      yield* until(() => log.includes("stopped a"))
      yield* release("a")
      expect(yield* stayedAway(() => settles.length > 0)).toBe(true)
      expect([...readings.keys()]).toEqual([cell])
      expect(log).not.toContain("mark one")
    }), 30_000)

  it.scopedLive("a tool that starts to refuse once the turn is over refuses the running cell's call too, which may catch it", () =>
    Effect.gen(function* () {
      const { runsOn, release, rest, settles } = yield* kernelOf()
      yield* runsOn("await tools.slow({ name: 'a' })\ntry { await tools.mark({ name: 'one' }) } catch (error) { console.log('caught ' + error.message) }")
      rest()
      yield* release("a")
      yield* until(() => settles.length === 1)
      expect(settles[0]?.outcome).toBe("succeeded")
      expect(saidOf(Arr.head(settles))).toContain("caught the rest is on")
    }), 30_000)

  it.scopedLive("a deleted session's running cell ends untold, its call interrupted", () =>
    Effect.gen(function* () {
      const { runsOn, deleteSession, log, settles } = yield* kernelOf()
      yield* runsOn(REST)
      yield* deleteSession("ses_1")
      yield* until(() => log.includes("stopped a"))
      expect(yield* stayedAway(() => settles.length > 0)).toBe(true)
    }), 30_000)

  it.scopedLive("an open cell that computes through its interrupt ends the worker, and the running one is told with its lines and its call's answer", () =>
    Effect.gen(function* () {
      const { runsOn, read, release, log, settles, busy, held } = yield* kernelOf()
      yield* runsOn(REST)
      const open = yield* Effect.forkChild(read(busy.line))
      yield* until(busy.runs)
      const stopping = yield* Effect.forkChild(Fiber.interrupt(open))
      yield* held.spend(GRACE_MS)
      yield* Fiber.join(stopping)
      yield* release("a")
      yield* until(() => settles.length === 1)
      expect(settles[0]?.outcome).toBe("lost")
      expect(saidOf(Arr.head(settles))).toContain("stopped in line 1 (tools.slow), which may have run in part; lines 2 to 4 did not run; the call answered: a answered")
      expect(log).not.toContain("mark one")
      expect(yield* read("'next'")).toContain("next")
    }), 30_000)

  it.scopedLive("a cell that computes past its limit and hears no stop fails with its worker, and the other is told with its lines", () =>
    Effect.gen(function* () {
      const { runsOn, release, log, settles, busy: { line, runs }, held } = yield* kernelOf()
      const waiting = cellOf(yield* runsOn(REST))
      const busy = cellOf(yield* runsOn(`await tools.slow({ name: 'c' })\n${line}\n'never'`))
      yield* release("c")
      yield* until(runs)
      yield* held.spend(COMPUTE_MS)
      yield* held.spend(GRACE_MS)
      yield* until(() => settles.length === 1)
      yield* release("a")
      yield* until(() => settles.length === 2)
      const of = (id: string) => Option.fromUndefinedOr(settles.find((each) => each.id === id))
      expect(Option.map(of(busy), (each) => each.outcome)).toEqual(Option.some("failed"))
      expect(saidOf(of(busy))).toContain("stopped at line 2; line 3 did not run")
      expect(Option.map(of(waiting), (each) => each.outcome)).toEqual(Option.some("lost"))
      expect(saidOf(of(waiting))).toContain("lines 2 to 4 did not run; the call answered: a answered")
      expect(log).not.toContain("mark one")
    }), 30_000)

  test("a lost cell says of itself what its row says when its server was killed", () => {
    for (const lines of [3, 4, 9]) {
      const at = { line: 3, lines, call: "slow" }
      const stood = { line: 3, lines, call: "tools.slow" }
      expect(lostWords(at, Option.none())).toBe(Handles.lostCell(stood))
      expect(lostWords(at, Option.some({ text: "done", state: Option.none() }))).toBe(Handles.lostCell({ ...stood, answered: "done" }))
      expect(lostWords({ line: 3, lines }, Option.none())).toBe(Handles.lostCell({ line: 3, lines }))
    }
  })
})
