import { describe, expect } from "bun:test"
import { Plugin, Rpc } from "@opencode/plugin/effect"
import { Effect, Schema } from "effect"
import { emptyWorkCounters, formatWorkCounters, withWorkCounters } from "./counters.ts"
import { once, simulationTest, type Spent } from "./seed.ts"
import * as World from "./world.ts"

const Ping = Rpc.define({
  id: "sim-counters.ping",
  methods: {
    ping: { input: Schema.Struct({ key: Schema.String }), output: Schema.Struct({ count: Schema.Number }) },
  },
  events: {},
})

const probe = Plugin.define({
  id: "sim-counters.probe",
  effect: (ctx) =>
    Effect.gen(function* () {
      yield* ctx.storage.set("a/1", { v: 1 })
      yield* ctx.storage.set("a/2", { v: 2 })
      yield* ctx.storage.set("b/1", { v: 3 })
      yield* ctx.rpc.register(Ping, {
        ping: ({ key }) =>
          Effect.gen(function* () {
            const page = yield* ctx.storage.scan({ prefix: key })
            return { count: page.entries.length }
          }),
      })
    }).pipe(Effect.orDie, Effect.asVoid),
})

describe("sim work counters", () => {
  simulationTest(
    "world.counters() and withWorkCounters() count worlds, plugins, restarts, scheduler, timers, storage, traces and wire clones",
    Effect.gen(function* () {
      const sink = emptyWorkCounters()
      const world = yield* withWorkCounters(
        sink,
        Effect.gen(function* () {
          const w = World.make({ seed: 1, script: () => World.say("ok") })
          yield* w.load(probe, { directory: "/work" })
          yield* w.rpc(Ping, "ping", { key: "a/" })
          w.runtime.fork(Effect.sleep("10 millis"))
          w.runtime.fork(Effect.sleep("10 millis"))
          w.runtime.fork(Effect.yieldNow)
          w.runtime.fork(Effect.yieldNow)
          yield* w.advance(10)
          yield* w.restart
          return w
        }),
      )
      const direct = world.counters()
      expect(sink).toEqual(direct)
      expect(direct.worldsBuilt).toBe(1)
      expect(direct.pluginStarts).toBe(2)
      expect(direct.restarts).toBe(1)
      expect(direct.runtimeForks).toBeGreaterThanOrEqual(8)
      expect(direct.schedulerTasks).toBeGreaterThanOrEqual(2)
      expect(direct.nondetBranches).toBeGreaterThanOrEqual(1)
      expect(direct.timersFired).toBe(2)
      expect(direct.storeWrites).toBe(6)
      expect(direct.storeScans).toBe(1)
      expect(direct.entriesVisited).toBeGreaterThanOrEqual(2)
      expect(direct.traceRecords).toBeGreaterThan(0)
      expect(direct.wireClones).toBeGreaterThan(0)
      expect(formatWorkCounters(direct)).toContain("worldsBuilt=1")
      expect(formatWorkCounters(direct)).toContain("restarts=1")
    }),
  )

  simulationTest(
    "once() isolates per-seed run.work and sums into spent.work across seeds",
    Effect.gen(function* () {
      const spent: Spent = { cpu: 0, wall: 0 }
      const seen: Array<number> = []
      const body = ({ seed, work }: { readonly seed: number; readonly work?: Readonly<ReturnType<typeof emptyWorkCounters>> }) =>
        Effect.gen(function* () {
          const w = World.make({ seed, script: () => World.say("ok") })
          yield* w.load(probe, { directory: "/work" })
          yield* w.rpc(Ping, "ping", { key: "a/" })
          seen.push(work?.worldsBuilt ?? 0)
          expect(work?.worldsBuilt).toBe(1)
          expect(work?.pluginStarts).toBe(1)
          expect(work?.storeWrites).toBe(3)
          expect(work?.storeScans).toBe(1)
        })
      yield* once("sim/counters.test.ts", spent, "two seeds", 1, body)
      yield* once("sim/counters.test.ts", spent, "two seeds", 2, body)
      expect(seen).toEqual([1, 1])
      expect(spent.work?.worldsBuilt).toBe(2)
      expect(spent.work?.pluginStarts).toBe(2)
      expect(spent.work?.storeWrites).toBe(6)
      expect(spent.work?.storeScans).toBe(2)
    }),
  )

  simulationTest(
    "sorted-prefix storage.scan visits only matching prefix keys across after, limit and delete",
    Effect.gen(function* () {
      const ScanProbe = Rpc.define({
        id: "sim-counters.scan-probe",
        methods: {
          scan: {
            input: Schema.Struct({ prefix: Schema.String, after: Schema.optional(Schema.String), limit: Schema.optional(Schema.Number) }),
            output: Schema.Struct({ keys: Schema.Array(Schema.String), next: Schema.optional(Schema.String) }),
          },
          remove: { input: Schema.Struct({ key: Schema.String }), output: Schema.Struct({ ok: Schema.Boolean }) },
        },
        events: {},
      })
      const scanner = Plugin.define({
        id: "sim-counters.scanner",
        effect: (ctx) =>
          Effect.gen(function* () {
            for (let index = 0; index < 40; index += 1) yield* ctx.storage.set(`noise/${String(index).padStart(2, "0")}`, index)
            yield* ctx.storage.set("want/b", 2)
            yield* ctx.storage.set("want/a", 1)
            yield* ctx.storage.set("want/d", 4)
            yield* ctx.storage.set("want/c", 3)
            yield* ctx.storage.set("z/tail", 99)
            yield* ctx.rpc.register(ScanProbe, {
              scan: (input) =>
                ctx.storage.scan(input).pipe(
                  Effect.map((page) => ({ keys: page.entries.map((entry) => entry.key), next: page.next })),
                ),
              remove: ({ key }) => ctx.storage.remove(key).pipe(Effect.as({ ok: true })),
            })
          }).pipe(Effect.orDie, Effect.asVoid),
      })
      const world = World.make({ seed: 1, script: () => World.say("ok") })
      yield* world.load(scanner, { directory: "/work" })
      const before = world.counters().entriesVisited
      const page1 = yield* world.rpc(ScanProbe, "scan", { prefix: "want/", limit: 2 })
      expect(page1).toEqual({ keys: ["want/a", "want/b"], next: "want/b" })
      const page2 = yield* world.rpc(ScanProbe, "scan", { prefix: "want/", after: "want/b", limit: 2 })
      expect(page2).toEqual({ keys: ["want/c", "want/d"] })
      const zero = yield* world.rpc(ScanProbe, "scan", { prefix: "want/", limit: 0 })
      expect(zero).toEqual({ keys: [] })
      const earlier = yield* world.rpc(ScanProbe, "scan", { prefix: "want/", after: "aaa" })
      expect(earlier).toEqual({ keys: ["want/a", "want/b", "want/c", "want/d"] })
      yield* world.rpc(ScanProbe, "remove", { key: "want/b" })
      const afterRemove = yield* world.rpc(ScanProbe, "scan", { prefix: "want/" })
      expect(afterRemove).toEqual({ keys: ["want/a", "want/c", "want/d"] })
      const visited = world.counters().entriesVisited - before
      // 5 scans over 4 matching keys out of 45 total entries; never walks the 40 noise/ keys.
      expect(visited).toBeLessThan(20)
    }),
  )

  simulationTest(
    "host.record() defers trace JSON formatting until world.trace() is read",
    Effect.gen(function* () {
      const world = World.make({ seed: 1, script: () => World.say("ok") })
      const beforeRecords = world.counters().traceRecords
      const beforeWire = world.counters().wireClones
      world.record("custom-a", { n: 1, skip: void 0 })
      world.record("custom-b", { n: 2 })
      expect(world.counters().traceRecords - beforeRecords).toBe(2)
      expect(world.counters().wireClones - beforeWire).toBe(0)
      const text = world.trace()
      expect(text).toContain('"kind":"custom-a","n":1')
      expect(text).toContain('"kind":"custom-b","n":2')
      const afterFirstRead = world.counters().wireClones
      expect(afterFirstRead - beforeWire).toBe(2)
      // Second read does not re-format already-materialized entries.
      expect(world.trace()).toBe(text)
      expect(world.counters().wireClones).toBe(afterFirstRead)
    }),
  )
})
