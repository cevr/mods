// Quiet wakes on the Sabbath and the cache TTL (acceptance law A, B, C): the
// staleness sweep sends no note over the rest, keeps what it would send and
// sends one coalesced note per session a minute after the rest; the owner's
// answer is never deferred; outside the rest a session hears only when the
// digest of what it would report changed, at a 52-minute tick.
import { describe, expect, test } from "bun:test"
import { Clock, Effect, Layer, Option } from "effect"
import { TestClock } from "effect/testing"
import { configurePlace, KNOWLTON, type Place, resetPlace, rest } from "@dotfiles/decider/sabbath"
import { GAP_MS } from "../stale.ts"
import { Freshness, layer as freshness } from "../fresh.ts"
import type { ItemInput } from "../item.ts"
import { layer as queues, QueueModel } from "../model.ts"
import { type Lost, NoteRefused, QueueHost, type Root } from "../service.ts"
import type { Linked } from "../stale.ts"
import * as MemoryDigest from "@dotfiles/opencode-digest/memory/log"
import * as MemoryStore from "./store.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { effectTest } from "../../../sim-tui/effect-test.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const SABBATH = Date.parse("2026-10-30T23:00:00Z")
const SPAN = rest(SABBATH, KNOWLTON)
const RELEASE = SPAN.end + MINUTE
const START = SPAN.start - 2 * HOUR
const VANCOUVER: Place = { name: "Vancouver, BC", lat: 49.2827, lon: -123.1207, timeZone: "America/Vancouver" }
const AT_VANCOUVER = Date.parse("2026-12-26T22:00:00Z")
const AT_KNOWLTON = Date.parse("2026-12-26T00:00:00Z")
const settle = Effect.forEach(Array.from({ length: 8 }), () => Effect.yieldNow, { discard: true })

const withVancouver = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.sync(() => configurePlace(VANCOUVER)).pipe(Effect.andThen(body), Effect.ensuring(Effect.sync(resetPlace)))

interface Noted {
  readonly sessionID: string
  readonly text: string
  readonly description: string
  readonly wake: boolean
  readonly kind: string
  readonly at: number
}

interface World {
  roots: ReadonlyArray<Root>
  readonly linked: Map<string, Linked>
  wakes: Option.Option<ReadonlyMap<string, ReadonlyArray<string>>>
  questions: Option.Option<ReadonlyMap<string, number>>
  refuse: boolean
  readonly notes: Array<Noted>
  lost: (sessionID: string, hashes: ReadonlyArray<string>) => Option.Option<Lost>
}

const worldOf = (): World => ({
  roots: [],
  linked: new Map(),
  wakes: Option.some(new Map()),
  questions: Option.some(new Map()),
  refuse: false,
  notes: [],
  lost: () => Option.none(),
})

const hostOf = (world: World) =>
  Layer.succeed(
    QueueHost,
    QueueHost.of({
      roots: Effect.sync(() => world.roots),
      linked: (sessionID) => Effect.sync(() => Option.fromNullishOr(world.linked.get(sessionID))),
      wakes: () => Effect.sync(() => world.wakes),
      questions: () => Effect.sync(() => world.questions),
      lost: (sessionID, hashes) => Effect.sync(() => world.lost(sessionID, hashes)),
      note: (sessionID, text, description, wake, kind) =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis
          if (world.refuse) return yield* Effect.fail(new NoteRefused({ sessionID, message: "the host said no" }))
          world.notes.push({ sessionID, text, description, wake, kind, at })
        }),
    }),
  )

const sweepTest = <A, E>(name: string, start: number, body: (world: World) => Effect.Effect<A, E, Freshness | QueueModel>) => {
  const world = worldOf()
  effectTest(
    name,
    TestClock.setTime(start).pipe(
      Effect.andThen(body(world)),
      Effect.provide(Layer.merge(freshness, queues).pipe(Layer.provide(Layer.mergeAll(MemoryStore.layer(MemoryStore.empty()), hostOf(world), MemoryDigest.writer())))),
      Effect.provide(TestClock.layer()),
    ),
    hangGuard("local-fixture"),
  )
}

const sweep = Freshness.use((fresh) => fresh.sweep)
const write = (sessionID: string, upsert: ReadonlyArray<ItemInput>, remove: ReadonlyArray<string> = []) =>
  QueueModel.use((queue) => queue.change(sessionID, { upsert, remove }))
const answer = (sessionID: string, id: string, given: string) =>
  QueueModel.use((queue) => queue.answer(sessionID, id, given))
const active = (world: World, ids: ReadonlyArray<string>) =>
  Clock.currentTimeMillis.pipe(
    Effect.map((now) => {
      world.roots = ids.map((id) => ({ id, busy: false, updated: now }))
    }),
  )
const later = (ms: number) => TestClock.adjust(ms).pipe(Effect.andThen(settle))
const staleItem = (id: string, text: string = `Item ${id}`): ItemInput => ({ id, text, state: "running", session: "ses_gone" })
const gone = (world: World) => world.linked.set("ses_gone", { state: "gone" })

/** A small deterministic generator for the property tests: a 32-bit LCG. */
const generator = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
}

describe("the Sabbath's rest (A)", () => {
  expect(SPAN.on).toBe(true)

  sweepTest("no staleness note over the rest; what changed is kept and arrives once, coalesced, at rest end + 1 minute", SABBATH, (world) =>
    Effect.gen(function* () {
      gone(world)
      yield* write("ses_root", [staleItem("a")])
      yield* active(world, ["ses_root"])
      expect(yield* sweep).toEqual([])
      expect(world.notes).toEqual([])
      yield* later(10 * MINUTE)
      yield* write("ses_root", [staleItem("b")])
      yield* active(world, ["ses_root"])
      expect(yield* sweep).toEqual([])
      expect(world.notes).toEqual([])
      // A tick after the rest but before its minute goes by neither wakes nor drops what is kept.
      yield* later(SPAN.end + 30_000 - (SABBATH + 10 * MINUTE))
      yield* active(world, ["ses_root"])
      expect(yield* sweep).toEqual([])
      expect(world.notes).toEqual([])
      // Not before the rest's end + a minute.
      yield* later(RELEASE - (SPAN.end + 30_000) - 1000)
      expect(world.notes).toEqual([])
      yield* later(1000)
      expect(world.notes).toHaveLength(1)
      expect(world.notes[0]).toMatchObject({ sessionID: "ses_root", wake: true, kind: "staleness", at: RELEASE })
      expect(world.notes[0]?.text).toContain("- a [running]: Item a")
      expect(world.notes[0]?.text).toContain("- b [running]: Item b")
      // The wake moved the session's clock: unchanged after the rest, nothing more.
      yield* later(GAP_MS)
      yield* active(world, ["ses_root"])
      expect(yield* sweep).toEqual([])
      expect(world.notes).toHaveLength(1)
    }),
  )

  sweepTest("an owner's answer is never deferred, even inside the rest", SABBATH, (world) =>
    Effect.gen(function* () {
      yield* write("ses_root", [{ id: "login", text: "Log into the bank", state: "needs-you", ask: "q1" }])
      yield* active(world, ["ses_root"])
      yield* answer("ses_root", "login", "Done")
      expect(world.notes).toHaveLength(1)
      expect(world.notes[0]).toMatchObject({ sessionID: "ses_root", wake: true, kind: "answer", at: SABBATH })
      expect(world.notes[0]?.text).toContain("Done")
    }),
  )

  sweepTest("with Vancouver configured, a sweep inside Vancouver's rest and after Knowlton's sends no staleness note", AT_VANCOUVER, (world) =>
    withVancouver(
      Effect.gen(function* () {
        expect(rest(AT_VANCOUVER, VANCOUVER).on).toBe(true)
        expect(rest(AT_VANCOUVER, KNOWLTON).on).toBe(false)
        gone(world)
        yield* write("ses_root", [staleItem("a")])
        yield* active(world, ["ses_root"])
        expect(yield* sweep).toEqual([])
        expect(world.notes).toEqual([])
      }),
    ),
  )

  sweepTest("with Vancouver configured, a sweep inside Knowlton's rest and before Vancouver's sends its staleness note", AT_KNOWLTON, (world) =>
    withVancouver(
      Effect.gen(function* () {
        expect(rest(AT_KNOWLTON, KNOWLTON).on).toBe(true)
        expect(rest(AT_KNOWLTON, VANCOUVER).on).toBe(false)
        gone(world)
        yield* write("ses_root", [staleItem("a")])
        yield* active(world, ["ses_root"])
        expect((yield* sweep).map((noted) => noted.sessionID)).toEqual(["ses_root"])
        expect(world.notes).toHaveLength(1)
        expect(world.notes[0]).toMatchObject({ sessionID: "ses_root", wake: true, kind: "staleness", at: AT_KNOWLTON })
      }),
    ),
  )
})

describe("the digest and the 52-minute tick (B)", () => {
  test("the gap between two staleness notes is 52 minutes, inside the 60-minute cache lifetime", () => {
    expect(GAP_MS).toBe(52 * MINUTE)
  })

  const WEDNESDAY = Date.parse("2026-11-18T08:00:00Z")

  sweepTest("an unchanged digest wakes nobody, however long; a change wakes once at the next tick", WEDNESDAY, (world) =>
    Effect.gen(function* () {
      gone(world)
      yield* write("ses_root", [staleItem("a")])
      yield* active(world, ["ses_root"])
      expect((yield* sweep).map((noted) => noted.sessionID)).toEqual(["ses_root"])
      expect(world.notes).toHaveLength(1)
      // Many ticks with the same report: no wake at all.
      for (let tick = 0; tick < 8; tick += 1) {
        yield* later(GAP_MS)
        yield* active(world, ["ses_root"])
        expect(yield* sweep).toEqual([])
      }
      expect(world.notes).toHaveLength(1)
      // A changed queue item is reported at the next tick, once.
      yield* write("ses_root", [{ id: "a", text: "Item a, restated", state: "running", session: "ses_gone" }])
      yield* later(GAP_MS)
      yield* active(world, ["ses_root"])
      expect((yield* sweep).map((noted) => noted.stale)).toEqual([["a"]])
      expect(world.notes).toHaveLength(2)
      expect(world.notes[1]?.text).toContain("Item a, restated")
      // The same report again: nothing.
      yield* later(GAP_MS)
      yield* active(world, ["ses_root"])
      expect(yield* sweep).toEqual([])
      // A change in the commitment standings (orchestrate's lost work): once at the next tick.
      world.lost = () => Option.some({ lines: ["orchestrate: lost one"], keys: ["/code/.work/app/orphan"], hashes: new Map() })
      yield* later(GAP_MS)
      yield* active(world, ["ses_root"])
      expect((yield* sweep).map((noted) => noted.sessionID)).toEqual(["ses_root"])
      expect(world.notes).toHaveLength(3)
      expect(world.notes[2]?.text).toContain("orchestrate: lost one")
      yield* later(GAP_MS)
      yield* active(world, ["ses_root"])
      expect(yield* sweep).toEqual([])
    }),
  )

  sweepTest("property: over ticks with an unchanged digest, wakes = 0; for a change, exactly one wake at the next tick", WEDNESDAY, (world) =>
    Effect.gen(function* () {
      gone(world)
      yield* write("ses_root", [staleItem("a")])
      yield* active(world, ["ses_root"])
      expect(yield* sweep).toHaveLength(1)
      let sent = 1
      // A deterministic random sequence of ticks, some changing the queue or the standings, most not.
      const next = generator(0x5eed)
      let orphans = 0
      for (let step = 0; step < 40; step += 1) {
        yield* later(GAP_MS)
        const changed = next() < 0.3
        if (changed) {
          if (next() < 0.5) yield* write("ses_root", [staleItem(`n${step}`)])
          else {
            orphans += 1
            const keys = Array.from({ length: orphans }, (_, index) => `/code/.work/app/orphan${index}`)
            world.lost = () => Option.some({ lines: ["orchestrate: committed work not on main"], keys, hashes: new Map() })
          }
        }
        yield* active(world, ["ses_root"])
        const got = yield* sweep
        if (changed) expect(got).toHaveLength(1)
        else expect(got).toHaveLength(0)
        sent += got.length
      }
      expect(world.notes).toHaveLength(sent)
    }),
  )
})

/** The moment a change at `at` is reported from: rest end + 1 minute inside the rest, else itself. */
const reportedFrom = (at: number): number => {
  if (at >= SPAN.start && at < RELEASE) return RELEASE
  return at
}

/** One deterministic run of ticks, changes and owner messages around a rest; the changes it made. */
const playRest = (seed: number, world: World) =>
  Effect.gen(function* () {
    gone(world)
    const next = generator(seed * 7919)
    yield* write("ses_root", [staleItem("a"), { id: "o1", text: "Owner item", state: "next", at: "2099-01-01T00:00:00Z" }])
    yield* active(world, ["ses_root"])
    expect(yield* sweep).toHaveLength(1)
    const changes: Array<{ readonly at: number; readonly id: string }> = [{ at: START, id: "a" }]
    let ownerAsked = false
    // Ticks at least the 52-minute gap apart, across the rest and two hours either side.
    let now = START
    let k = 0
    while (now < SPAN.end + 3 * HOUR) {
      // Now and then a change before this tick.
      let count = 0
      if (next() < 0.25) count = 1
      for (let index = 0; index < count; index += 1) {
        const gap = Math.floor(next() * 40 * MINUTE)
        if (now + gap >= SPAN.end + 3 * HOUR) break
        yield* later(gap)
        now += gap
        k += 1
        const id = `c${k}`
        yield* write("ses_root", [staleItem(id)])
        changes.push({ at: now, id })
      }
      if (!ownerAsked && next() < 0.4) {
        ownerAsked = true
        const before = world.notes.length
        yield* answer("ses_root", "o1", "Yes")
        expect(world.notes.length).toBe(before + 1)
        expect(world.notes.at(-1)).toMatchObject({ kind: "answer", wake: true, at: now })
      }
      const tickAt = now + GAP_MS + Math.floor(next() * 3 * MINUTE)
      yield* later(tickAt - now)
      now = tickAt
      yield* active(world, ["ses_root"])
      yield* sweep
    }
    return changes
  })

/** What the notes of one rest run must say. */
const verifyRest = (world: World, changes: ReadonlyArray<{ readonly at: number; readonly id: string }>) => {
  const notes = () => world.notes.filter((note) => note.kind === "staleness")
  // Nothing staleness-waking happened over the rest, nor before rest end + a minute.
  for (const note of notes()) {
    expect(note.at < SPAN.start || note.at >= RELEASE).toBe(true)
  }
  // Every change inside the rest is in the one coalesced wake at release, exactly once; every change after it
  // is reported by the first tick after it, and no wake reports nothing new.
  const during = changes.filter((change) => change.at >= SPAN.start && change.at < RELEASE)
  if (during.length > 0) {
    const atRelease = notes().filter((note) => note.at === RELEASE)
    expect(atRelease).toHaveLength(1)
    for (const change of during) expect(atRelease[0]?.text).toContain(`- ${change.id} [running]`)
  }
  const ordered = [...notes()].sort((left, right) => left.at - right.at)
  for (const change of changes) {
    const first = ordered.find((note) => note.at >= Math.max(change.at, reportedFrom(change.at)))
    expect(first).toBeDefined()
    expect(first?.text).toContain(`- ${change.id} [running]`)
  }
  // A wake at a tick outside the rest reports the newest change since the previous wake.
  for (const note of ordered.filter((each) => each.at !== RELEASE)) {
    expect(changes.some((change) => change.at <= note.at && note.text.includes(`- ${change.id} [running]`))).toBe(true)
  }
  // Every wake outside the release is at most one per tick: consecutive wakes are a gap apart.
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index - 1]?.at === RELEASE) continue
    expect((ordered[index]?.at ?? 0) - (ordered[index - 1]?.at ?? 0)).toBeGreaterThanOrEqual(GAP_MS)
  }
}

describe("nothing that woke before is dropped (C)", () => {
  for (const seed of [1, 2, 3, 4]) {
    sweepTest(`property: random ticks, changes and owner messages around a rest (seed ${seed})`, START, (world) =>
      Effect.gen(function* () {
        const changes = yield* playRest(seed, world)
        verifyRest(world, changes)
      }),
    )
  }
})
