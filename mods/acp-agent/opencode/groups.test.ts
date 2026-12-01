import { describe, expect } from "bun:test"
import { Context, Effect, Fiber, Layer, Option, Ref, type Schema } from "effect"
import { TestClock } from "effect/testing"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import type { Found } from "@dotfiles/opencode-wake/registry"
import { Groups } from "../service.ts"
import * as OpenCodeGroups from "./groups.ts"

/** A storage in a Ref, and processes from a table, whose signals are kept. */
const world = (alive: ReadonlyMap<number, Found>) =>
  Effect.gen(function* () {
    const kept = yield* Ref.make(new Map<string, Schema.Json>())
    const signals = yield* Ref.make<ReadonlyArray<string>>([])
    const storage = {
      set: (key: string, value: Schema.Json) => Ref.update(kept, (map) => new Map(map).set(key, value)),
      remove: (key: string) => Ref.update(kept, (map) => new Map([...map].filter(([name]) => name !== key))),
      scan: (options: { readonly prefix: string }) =>
        Effect.map(Ref.get(kept), (map) => ({ entries: [...map].flatMap(([key, value]) => Option.toArray(Option.liftPredicate({ key, value }, (entry) => entry.key.startsWith(options.prefix)))) })),
    }
    const processes = {
      find: (pid: number) => Effect.succeed(Option.fromUndefinedOr(alive.get(pid))),
      signal: (group: number, signal: "SIGTERM" | "SIGKILL") => Ref.update(signals, (all) => [...all, `${signal} ${group}`]),
    }
    const services = yield* Layer.build(OpenCodeGroups.layer(storage, processes))
    return { groups: Context.get(services, Groups), kept, signals }
  })

describe("agy groups beyond the server's life", () => {
  effectTest(
    "a group left by a dead server is ended while its leader is the same process; a reused pid and an ended group are left alone",
    Effect.gen(function* () {
      const alive = new Map<number, Found>([
        [501, { start: "Tue Dec  1 10:00:00 2026", group: 501 }],
        [502, { start: "Tue Dec  1 10:00:00 2026", group: 502 }],
      ])
      const before = yield* world(alive)
      yield* before.groups.started(501)
      yield* before.groups.started(502)
      yield* before.groups.started(503)
      yield* before.groups.ended(502)
      expect([...(yield* Ref.get(before.kept)).keys()]).toEqual(["group/501"])
      const reaping = yield* Effect.forkChild(before.groups.reap)
      yield* TestClock.adjust("3 seconds")
      expect(yield* Fiber.join(reaping)).toBe(1)
      expect(yield* Ref.get(before.signals)).toEqual(["SIGTERM 501", "SIGKILL 501"])
      expect((yield* Ref.get(before.kept)).size).toBe(0)

      const reused = yield* world(new Map([[601, { start: "Tue Dec  1 10:00:00 2026", group: 601 }]]))
      yield* reused.groups.started(601)
      const later = yield* world(new Map([[601, { start: "Tue Dec  1 11:30:00 2026", group: 601 }]]))
      yield* Ref.set(later.kept, yield* Ref.get(reused.kept))
      expect(yield* later.groups.reap).toBe(0)
      expect(yield* Ref.get(later.signals)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    hangGuard("in-memory"),
  )
})
