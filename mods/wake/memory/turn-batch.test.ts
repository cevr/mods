// The handles of one turn are one batch (owner, 2026-12-20: "notified only once all those handles are settled"):
// the session is woken once, when the last call its cells left running in that turn has settled, by one letter that
// names them all; a failed or stopped call counts as settled; a batch whose last call is still running a cap after
// its turn ended is told once at the cap, naming what still runs (not killed), and the late ones are a new batch with
// no cap, told once when the last of them settles (at most two wakes a batch); a
// restart keeps the batch (a value stays in its server's memory only); a turn that runs meanwhile takes what settled so far, and the last
// letter names those only by id; a handle opened outside a turn keeps the burst window (H6).
import { describe, expect } from "bun:test"
import { Clock, Context, Effect, Exit, Layer, Match, Option, Schema, Scope } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import * as Handles from "../handle.ts"
import * as MemoryCourier from "./courier.ts"
import * as MemoryStore from "./store.ts"
import { Registry, layer } from "../registry.ts"

interface World {
  readonly store: MemoryStore.MemoryWakes
  readonly sessions: MemoryCourier.MemorySessions
  /** Each session's running turn, by when it started. */
  readonly turns: Map<string, number>
  readonly running: Set<string>
}

const world = (): World => ({ store: MemoryStore.empty(), sessions: MemoryCourier.empty("ses_a"), turns: new Map(), running: new Set(["srv_1"]) })

const instance = (w: World) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const registry = layer({
      server: "srv_1",
      location: "/work/app",
      live: (id) => Effect.sync(() => w.running.has(id)),
      busy: (sessionID) => Effect.sync(() => w.turns.has(sessionID)),
      turn: (sessionID) => Effect.sync(() => Option.fromUndefinedOr(w.turns.get(sessionID))),
    }).pipe(Layer.provide(Layer.merge(MemoryStore.layer(w.store), MemoryCourier.layer(w.sessions))))
    const service = Context.get(yield* Layer.buildWithScope(registry, scope), Registry)
    return { registry: service, stop: Scope.close(scope, Exit.void) }
  })

type Live = Effect.Success<ReturnType<typeof instance>>["registry"]

const inbox = (w: World) => w.sessions.inboxes.get("ses_a") ?? []
const call = (id: string) => ({ id, sessionID: "ses_a", kind: "call" as const, tool: Option.some("webfetch") })
const ended = (id: string, outcome: Handles.Outcome = "succeeded") => ({ id, outcome, value: Option.some<Schema.Json>(`value of ${id}`), to: Option.none() })

/** A turn of the session that opens `ids` (its cells' cut calls), then ends: the host's end of its execution. */
const turnLeaving = (w: World, registry: Live, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis
    w.turns.set("ses_a", start)
    for (const id of ids) yield* registry.open(call(id))
    yield* TestClock.adjust(1_000)
    w.turns.delete("ses_a")
    yield* registry.ended("ses_a", yield* Clock.currentTimeMillis)
  })

/** A small deterministic generator: the same seed, the same orders and gaps. */
const random = (seed: number) => {
  let state = seed
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state % below
  }
}

describe("one turn's handles are one batch", () => {
  it.effect("any order and timing of N settles (succeeded, failed, stopped) wakes the session once, after the last, naming all N", () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 24; seed++) {
        const next = random(seed)
        const w = world()
        const { registry, stop } = yield* instance(w)
        const count = 2 + next(9)
        const ids = Array.from({ length: count }, (_, index) => `h${index + 1}`)
        yield* turnLeaving(w, registry, ids)
        const order = [...ids].sort(() => next(3) - 1)
        const outcomes = ["succeeded" as const, ...order.slice(1).map(() => (["succeeded", "failed", "stopped"] as const)[next(3)])]
        for (const [index, id] of order.entries()) {
          yield* TestClock.adjust(next(60_000))
          const outcome = outcomes[index]!
          if (outcome === "stopped") yield* registry.cancel("ses_a", id)
          else yield* registry.settle(ended(id, outcome))
          if (index < order.length - 1) {
            yield* TestClock.adjust(Handles.WINDOW_MS * 2)
            expect({ seed, early: inbox(w) }).toEqual({ seed, early: [] })
          }
        }
        yield* TestClock.adjust(60_000)
        expect({ seed, letters: inbox(w).length }).toEqual({ seed, letters: 1 })
        const [letter] = inbox(w)
        expect(letter?.resume).toBe(true)
        for (const id of ids) expect(letter?.letter.text).toContain(id)
        const count_ = (word: string) => outcomes.filter((each) => each === word).length
        const stopped = count_("stopped")
        expect(letter?.letter.text.split("\n")[0]).toBe(
          `${count} handles settled: ${count_("succeeded")} succeeded, ${count_("failed")} failed${[`, ${stopped} stopped`].filter(() => stopped > 0).join("")}. Read each with \`await tools.handles.get(id)\`.`,
        )
        yield* stop
      }
    }),
  )

  it.effect("a batch whose last call never settles is told once at the cap, naming the results and the call still running; the late ones wake once more, when the last of them settles", () =>
    Effect.gen(function* () {
      const w = world()
      const { registry } = yield* instance(w)
      yield* turnLeaving(w, registry, ["h1", "h2", "h3", "h4"])
      for (const id of ["h1", "h2", "h3"]) {
        yield* TestClock.adjust(30_000)
        yield* registry.settle(ended(id, Match.value(id).pipe(Match.when("h2", (): Handles.Outcome => "failed"), Match.orElse((): Handles.Outcome => "succeeded"))))
      }
      // The cap runs from the turn's end.
      yield* TestClock.adjust(Handles.CAP_MS - 90_000 - 1)
      expect(inbox(w)).toEqual([])
      yield* TestClock.adjust(1)
      expect(inbox(w)).toHaveLength(1)
      const text = inbox(w)[0]?.letter.text ?? ""
      expect(text.split("\n")[0]).toBe("3 handles settled: 2 succeeded, 1 failed; 1 still running after 10 min. Read each with `await tools.handles.get(id)`.")
      for (const id of ["h1", "h2", "h3"]) expect(text).toContain(`- ${id} call webfetch`)
      expect(text).toContain('- h4 call webfetch: still running after 10 min; read it with `await tools.handles.get("h4")`, stop it with `await tools.handles.cancel("h4")`')
      // A reader that sets notices apart knows it by its source, never by its words.
      expect(inbox(w)[0]?.letter.metadata["source"]).toBe(Handles.LETTER_SOURCE)
      // Not killed by the cap.
      expect(yield* registry.get("ses_a", "h4")).toEqual({ state: "open", kind: "call" })
      // Still stuck three hours on: no other letter.
      yield* TestClock.adjust(3 * 60 * 60_000)
      expect(inbox(w)).toHaveLength(1)
      yield* registry.settle(ended("h4"))
      yield* TestClock.adjust(Handles.WINDOW_MS)
      expect(inbox(w)).toHaveLength(2)
      expect(inbox(w)[1]?.letter.text).toContain('- h4 call webfetch: succeeded at')
      expect(inbox(w)[1]?.letter.text.split("\n")[0]).toBe("1 handle settled: 1 succeeded, 0 failed. Read each with `await tools.handles.get(id)`.")
      yield* TestClock.adjust(10 * Handles.CAP_MS)
      expect(inbox(w)).toHaveLength(2)
    }).pipe(Effect.scoped),
  )

  it.effect("across a restart the batch is kept and its one letter still comes, naming every call (a value is its server's memory only)", () =>
    Effect.gen(function* () {
      const w = world()
      const first = yield* instance(w)
      yield* turnLeaving(w, first.registry, ["h1", "h2", "h3"])
      yield* TestClock.adjust(5_000)
      yield* first.registry.settle(ended("h1"))
      yield* TestClock.adjust(5_000)
      expect(inbox(w)).toEqual([])
      // The server goes: its open calls are lost, and the batch is whole.
      yield* first.stop
      const second = yield* instance(w)
      yield* second.registry.start
      yield* TestClock.adjust(Handles.WINDOW_MS)
      expect(inbox(w)).toHaveLength(1)
      const text = inbox(w)[0]?.letter.text ?? ""
      expect(text.split("\n")[0]).toBe("3 handles settled: 1 succeeded, 0 failed, 2 lost. Read each with `await tools.handles.get(id)`.")
      expect(text).toContain("- h1 call webfetch: succeeded at 1970-01-01T00:00:06Z")
      expect(text).not.toContain("value of h1")
      expect(text).toContain("- h2 call webfetch: lost at")
      expect(yield* second.registry.get("ses_a", "h1")).toMatchObject({ state: "settled", disposition: "succeeded" })
      yield* TestClock.adjust(10 * Handles.CAP_MS)
      expect(inbox(w)).toHaveLength(1)
    }).pipe(Effect.scoped),
  )

  it.effect("a turn that runs meanwhile takes what settled so far; the batch's last letter names those by id only", () =>
    Effect.gen(function* () {
      const w = world()
      const { registry } = yield* instance(w)
      yield* turnLeaving(w, registry, ["h1", "h2", "h3"])
      yield* TestClock.adjust(10_000)
      yield* registry.settle(ended("h1"))
      yield* TestClock.adjust(10_000)
      // The owner writes: a turn runs, and what settles now joins it with what settled before.
      w.turns.set("ses_a", yield* Clock.currentTimeMillis)
      yield* registry.settle(ended("h2"))
      expect(inbox(w)).toHaveLength(1)
      expect(inbox(w)[0]?.letter.text).toContain('"value of h1"')
      expect(inbox(w)[0]?.letter.text).toContain('"value of h2"')
      yield* TestClock.adjust(5_000)
      w.turns.delete("ses_a")
      yield* registry.ended("ses_a", yield* Clock.currentTimeMillis)
      yield* TestClock.adjust(60_000)
      expect(inbox(w)).toHaveLength(1)
      yield* registry.settle(ended("h3", "failed"))
      yield* TestClock.adjust(Handles.WINDOW_MS)
      expect(inbox(w)).toHaveLength(2)
      const last = inbox(w)[1]
      expect(last?.resume).toBe(true)
      expect(last?.letter.text.split("\n")[0]).toBe("3 handles settled: 2 succeeded, 1 failed. Read each with `await tools.handles.get(id)`.")
      expect(last?.letter.text).toContain('- h3 call webfetch: failed at')
      expect(last?.letter.text).toContain("Told before: h1, h2.")
      expect(last?.letter.text).not.toContain('"value of h1"')
    }).pipe(Effect.scoped),
  )

  it.effect("get and cancel answer for a batched handle as for any other; a stopped one counts as settled", () =>
    Effect.gen(function* () {
      const w = world()
      const { registry } = yield* instance(w)
      yield* turnLeaving(w, registry, ["h1", "h2"])
      expect(yield* registry.get("ses_a", "h1")).toEqual({ state: "open", kind: "call" })
      expect(yield* registry.cancel("ses_a", "h1")).toBe(true)
      expect(yield* registry.get("ses_a", "h1")).toEqual({ state: "cancelled" })
      yield* TestClock.adjust(30_000)
      expect(inbox(w)).toEqual([])
      yield* registry.settle(ended("h2"))
      yield* TestClock.adjust(Handles.WINDOW_MS)
      expect(inbox(w)).toHaveLength(1)
      expect(inbox(w)[0]?.letter.text.split("\n")[0]).toBe("2 handles settled: 1 succeeded, 0 failed, 1 stopped. Read each with `await tools.handles.get(id)`.")
      expect(inbox(w)[0]?.letter.text).toContain("Stopped: h1.")
      expect(yield* registry.get("ses_a", "h2")).toEqual({ state: "settled", disposition: "succeeded", value: "value of h2" })
    }).pipe(Effect.scoped),
  )
})
