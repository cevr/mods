// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports run the psychoscript worker
// A psychoscript cell that runs on outlives its worker (mods/kernel/CELL-OUTLIVES-TURN.md (d)): a stop of the worker
// under a living plugin parks it, the next worker resumes it where it stood, and no call or line of it runs twice.
// Through the kernel tool on real workers, the wakes' registry stood in. A plugin's or server's stop is
// cell-outlives-turn.test.ts's.
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Array as Arr, Effect } from "effect"
import { cellOf, kernelOf, REST, saidOf, SESSION } from "./cell-parks.fixture.ts"
import { stayedAway, until, untilEffect } from "./held-clock.fixture.ts"

/** Work that ends its worker once `c` answers, no other cell open: it moved, so it is lost with it. */
const CRASH = "(async () => { await tools.slow({ name: 'c' }); process.exit(3) })(); 'left'"
const IDLE_MS = 5_000
const count = (log: ReadonlyArray<string>, each: string) => log.filter((one) => one === each).length

describe("a psychoscript cell whose worker ends under it", () => {
  it.scopedLive("a planned stop parks it past a line it ran since its answer; the kernel starts one worker, which resumes it: no call or line twice, one wake", () =>
    Effect.gen(function* () {
      const { read, runsOn, release, stop, starts, log, settles } = yield* kernelOf()
      const cell = cellOf(yield* runsOn(REST))
      yield* release("a")
      yield* until(() => log.includes("slow b"))
      yield* stop
      // The call answers while no worker runs, or as the next one starts: the cell hears it there.
      yield* release("b")
      yield* until(() => settles.length > 0)
      expect(log).toEqual(["slow a", "mark two", "slow b", "mark three"])
      expect(starts()).toBe(2)
      expect(settles.map((each) => [each.id, each.outcome])).toEqual([[cell, "succeeded"]])
      expect(saidOf(Arr.head(settles))).toContain("after a answered b answered")
      expect(saidOf(Arr.head(settles))).not.toContain("early")
      expect(yield* read("got + ', ' + last")).toContain("a answered, b answered")
    }), 30_000)

  it.scopedLive("what it printed between its answer and the stop is in its wake, once", () =>
    Effect.gen(function* () {
      const { runsOn, release, stop, log, settles } = yield* kernelOf()
      yield* runsOn("await tools.slow({ name: 'a' })\nconsole.log('between')\nawait tools.slow({ name: 'b' })\nconsole.log('last')")
      yield* release("a")
      yield* until(() => log.includes("slow b"))
      yield* stop
      yield* release("b")
      yield* until(() => settles.length > 0)
      expect(saidOf(Arr.head(settles)).match(/between|last/g)).toEqual(["between", "last"])
    }), 30_000)

  it.scopedLive("stopped again and again, each stop planned, it still ends once", () =>
    Effect.gen(function* () {
      const { runsOn, release, stop, starts, alive, log, settles } = yield* kernelOf()
      yield* runsOn(REST)
      for (const already of [1, 2, 3]) {
        yield* stop
        yield* until(() => starts() === already + 1)
        yield* untilEffect(alive)
        expect(yield* stayedAway(() => settles.length > 0)).toBe(true)
      }
      yield* release("a")
      yield* release("b")
      yield* until(() => settles.length > 0)
      expect(log).toEqual(["slow a", "mark two", "slow b", "mark three"])
      expect(settles.map((each) => each.outcome)).toEqual(["succeeded"])
    }), 30_000)

  it.scopedLive("a crash with the turn over: one that has not moved since the save is resumed by a worker the kernel starts, and wakes once", () =>
    Effect.gen(function* () {
      const { read, runsOn, release, starts, log, settles } = yield* kernelOf()
      yield* read(CRASH)
      const cell = cellOf(yield* runsOn(REST))
      yield* release("c")
      yield* until(() => starts() === 2)
      yield* release("a")
      yield* release("b")
      yield* until(() => settles.some((each) => each.id === cell))
      expect(log.filter((each) => each !== "slow c")).toEqual(["slow a", "mark two", "slow b", "mark three"])
      expect(settles.filter((each) => each.id === cell).map((each) => each.outcome)).toEqual(["succeeded"])
      expect(starts()).toBe(2)
    }), 30_000)

  it.scopedLive("a crash twice, the cell not moved and no cell run between: it is told lost once, with its lines, and no third worker starts", () =>
    Effect.gen(function* () {
      const { read, runsOn, release, starts, restores, crash, alive, log, settles } = yield* kernelOf()
      const cell = cellOf(yield* runsOn("await tools.slow({ name: 'a' })\nawait tools.mark({ name: 'two' })"))
      const before = restores()
      yield* crash
      yield* until(() => starts() === 2)
      yield* until(() => restores() > before)
      yield* crash
      yield* untilEffect(Effect.map(alive, (up) => !up))
      yield* release("a")
      yield* until(() => settles.length > 0)
      expect(yield* stayedAway(() => settles.length > 1 || starts() > 2, 500)).toBe(true)
      expect(settles.map((each) => [each.id, each.outcome])).toEqual([[cell, "lost"]])
      expect(saidOf(Arr.head(settles))).toContain("line 2 did not run")
      expect(log).toEqual(["slow a"])
      expect(starts()).toBe(2)
      expect(yield* read("'next'")).toContain("next")
    }), 30_000)

  it.scopedLive("a crash while the session has an open call: the cell is resumed by the one worker that follows it", () =>
    Effect.gen(function* () {
      const { read, runsOn, release, starts, log, settles } = yield* kernelOf()
      const cell = cellOf(yield* runsOn(REST))
      const [, next] = yield* Effect.all([read("process.exit(3)"), Effect.andThen(Effect.yieldNow, read("'next'"))], { concurrency: 2 })
      expect(next).toContain("next")
      yield* release("a")
      yield* release("b")
      yield* until(() => settles.length > 0)
      expect(settles.map((each) => [each.id, each.outcome])).toEqual([[cell, "succeeded"]])
      expect(log).toEqual(["slow a", "mark two", "slow b", "mark three"])
      expect(starts()).toBe(2)
    }), 30_000)

  it.scopedLive("a crash after it moved: never resumed from the older save, told lost once with its lines and its call's answer", () =>
    Effect.gen(function* () {
      const { read, runsOn, release, log, settles } = yield* kernelOf()
      yield* read(CRASH)
      const cell = cellOf(yield* runsOn(REST))
      yield* release("a")
      yield* until(() => log.includes("slow b"))
      yield* release("c")
      // The crash told: the cell that ended the worker is lost with it, at once.
      yield* until(() => settles.length === 1)
      yield* release("b")
      yield* until(() => settles.some((each) => each.id === cell))
      expect(yield* stayedAway(() => settles.length > 2)).toBe(true)
      const mine = settles.filter((each) => each.id === cell)
      expect(mine.map((each) => each.outcome)).toEqual(["lost"])
      expect(saidOf(Arr.head(mine))).toContain("stopped in line 4 (tools.slow), which may have run in part; lines 5 to 6 did not run; not saved when it stopped, so each holds what the last save has: got, last; the call answered: b answered")
      expect(count(log, "mark two")).toBe(1)
      expect(log).not.toContain("mark three")
    }), 30_000)

  it.scopedLive("a worker that cannot be started for it ends it as lost, once", () =>
    Effect.gen(function* () {
      const { runsOn, release, stop, failStarts, settles } = yield* kernelOf()
      const cell = cellOf(yield* runsOn(REST))
      failStarts()
      yield* stop
      yield* release("a")
      yield* until(() => settles.length > 0)
      expect(yield* stayedAway(() => settles.length > 1)).toBe(true)
      expect(settles.map((each) => [each.id, each.outcome])).toEqual([[cell, "lost"]])
    }), 30_000)

  it.scopedLive("the worker started for it stops once it sits idle, as any does", () =>
    Effect.gen(function* () {
      const { runsOn, release, stop, alive, log, settles, held } = yield* kernelOf({ idleMs: IDLE_MS })
      yield* runsOn(REST)
      yield* stop
      yield* release("a")
      yield* until(() => log.includes("slow b"))
      // Idle for its whole time but for the cell that runs on: it is not stopped.
      yield* held.move(IDLE_MS)
      expect(yield* stayedAway(() => settles.length > 0)).toBe(true)
      expect(yield* alive).toBe(true)
      yield* release("b")
      yield* until(() => settles.length > 0)
      yield* held.spend(IDLE_MS)
      yield* untilEffect(Effect.map(alive, (up) => !up))
    }), 30_000)

  it.scopedLive("a tool that refuses by then refuses the resumed cell's call, which fails it as it would any cell", () =>
    Effect.gen(function* () {
      const { runsOn, release, stop, rest, log, settles } = yield* kernelOf()
      yield* runsOn(REST)
      yield* stop
      rest()
      yield* release("a")
      yield* until(() => settles.length > 0)
      expect(settles.map((each) => each.outcome)).toEqual(["failed"])
      expect(saidOf(Arr.head(settles))).toContain("the rest is on")
      expect(log).toEqual(["slow a"])
    }), 30_000)

  it.scopedLive("a cancel reaches a resumed cell, and a deleted session's ends untold with no worker started for it", () =>
    Effect.gen(function* () {
      const { read, runsOn, release, stop, starts, deleteSession, log, settles } = yield* kernelOf()
      const cell = cellOf(yield* runsOn(REST))
      yield* stop
      expect(yield* read(`JSON.stringify(await tools.handles.cancel("${cell}"))`)).toContain("lines 3 to 6 did not run")
      yield* release("a")
      yield* runsOn("await tools.slow({ name: 'd' })\nawait tools.mark({ name: 'four' })")
      const before = starts()
      yield* deleteSession(SESSION)
      yield* release("d")
      expect(yield* stayedAway(() => settles.length > 0 || starts() > before, 500)).toBe(true)
      expect(starts()).toBe(before)
      expect(log).toEqual(["slow a", "slow d"])
      expect(settles).toEqual([])
    }), 30_000)
})
