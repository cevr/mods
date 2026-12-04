// OpenCode's FleetStore over a stand-in for the plugin's storage that answers
// one entry per page, so every read walks the pages; and over a storage that
// fails, which the store reads as an empty fleet and writes past. And the
// tokens hosts tell each other: a peer's buckets reach this host's SpendStore,
// so two hosts' spends on one login give the rows one host's would; a report
// taken twice or out of order adds nothing; a peer that tells no tokens by kind
// leaves a blind span whose intervals are marked and move no rate.
import * as BunServices from "@effect/platform-bun/BunServices"
import { expect, test } from "bun:test"
import { Context, Effect, FileSystem, Layer, Option, Path, type Schema } from "effect"
import { TestClock } from "effect/testing"
import { BUCKET_MS, bucketsOf, PeerReported, PollClaimed, report, StartRecorded } from "../fleet.ts"
import { fleetStoreLaws } from "../laws.ts"
import type { Spend } from "../provider/domain.ts"
import { PRICED, worldOf, WORTH_PROVIDER, WORTH_WINDOW } from "../provider/laws.ts"
import * as MemorySpends from "../provider/memory/spend-store.ts"
import * as MemoryUsage from "../provider/memory/usage-store.ts"
import { SpendStore, UsageStore, Worth } from "../provider/service.ts"
import * as WorthLayer from "../provider/worth-layer.ts"
import { FleetStore } from "../service.ts"
import type { Report } from "../status.ts"
import { it } from "effect-bun-test"
import * as OpenCodeFleet from "./fleet.ts"
import type { Storage } from "./ledger.ts"
import * as SpendStoreLive from "./spend-store.ts"

const pagedByOne = (entries: Map<string, Schema.Json>): Storage => ({
  scan: ({ prefix, after }) =>
    Effect.sync(() => {
      const keys = [...entries.keys()].filter((key) => key.startsWith(prefix) && (after === undefined || key > after)).sort()
      const [key, ...rest] = keys
      return key === undefined
        ? { entries: [] }
        : { entries: [{ key, value: entries.get(key) }], ...(rest.length > 0 ? { next: key } : {}) }
    }),
  set: (key, value) => Effect.sync(() => void entries.set(key, value)),
  remove: (key) => Effect.sync(() => void entries.delete(key)),
})

it.effect("admission confirms a durable frozen launch, and refuses damaged or unwritable storage", () => Effect.gen(function* () {
  const entries = new Map<string, Schema.Json>()
  const start = { id: "mac:one", at: 1000, providerID: "anthropic", model: "claude-opus-5-5", cost: 0.02 }
  const plugin = OpenCodeFleet.layer(pagedByOne(entries))
  const store = Context.get(yield* Layer.build(plugin), FleetStore)
  const reserve = store.reserve
  expect(yield* reserve(start)).toEqual(start)
  expect(yield* reserve({ ...start, cost: 0.001 })).toEqual(start)
  const restarted = OpenCodeFleet.layer(pagedByOne(entries))
  expect(yield* Context.get(yield* Layer.build(restarted), FleetStore).starts).toEqual([start])
  entries.set("fleet/start/broken", { invalid: true })
  expect((yield* Effect.result(reserve({ ...start, id: "mac:two" })))._tag).toBe("Failure")
  const denied = OpenCodeFleet.layer({ ...pagedByOne(new Map()), set: () => Effect.fail("disk full") })
  expect((yield* Effect.result(Context.get(yield* Layer.build(denied), FleetStore).reserve(start)))._tag).toBe("Failure")
}).pipe(Effect.scoped))

fleetStoreLaws("OpenCode's FleetStore", () => {
  const entries = new Map<string, Schema.Json>()
  return () => OpenCodeFleet.layer(pagedByOne(entries))
})

test("keeps one key per start and per peer, under fleet/, beside the ledger's", () => {
  const entries = new Map<string, Schema.Json>()
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* FleetStore
      const start = { providerID: "anthropic", at: 1_800_000_000_000 }
      yield* store.record([StartRecorded.make({ start }), PollClaimed.make({ peer: "work box", at: 5 })], {
        starts: [start],
        peers: { "work box": { polledAt: 5 } },
      })
      expect([...entries.keys()].map((key) => key.replace(/[0-9a-f-]{36}$/, "<id>"))).toEqual([
        "fleet/start/001800000000000/<id>",
        "fleet/peer/work%20box",
      ])
      expect([...entries.values()]).toEqual([start, { polledAt: 5 }])
    }).pipe(Effect.provide(OpenCodeFleet.layer(pagedByOne(entries)))),
  )
})

test("a storage that fails reads an empty fleet, and a write to it is lost without failing", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* FleetStore
      const start = { providerID: "anthropic", at: 1 }
      yield* store.record([StartRecorded.make({ start })], { starts: [start], peers: {} })
      expect(yield* store.read).toEqual({ starts: [], peers: {} })
    }).pipe(
      Effect.provide(
        OpenCodeFleet.layer({
          scan: () => Effect.fail("storage down"),
          set: () => Effect.fail("storage down"),
          remove: () => Effect.fail("storage down"),
        }),
      ),
    ),
  ))

// ── The tokens hosts tell each other ──

const HOUR = 60 * 60_000
/** The pool the laws' provider is reached by, as a peer's tally names it. */
const LAW_POOL = WORTH_PROVIDER.integrations[0]

/** A host: its fleet over a storage of its own (telling its tokens as `host`), its usage and its spends in memory, and Worth over them, blind where its fleet says. */
const hostOf = (host: string, entries = new Map<string, Schema.Json>()) =>
  Effect.map(
    Layer.build(
      Layer.mergeAll(
        OpenCodeFleet.layer(pagedByOne(entries), OpenCodeFleet.authority(), { host, providers: [WORTH_PROVIDER.id] }),
        WorthLayer.layer([WORTH_PROVIDER], () => Effect.map(OpenCodeFleet.blind(pagedByOne(entries)), (spans) => spans.filter((span) => span.pool === LAW_POOL))),
      ).pipe(Layer.provideMerge(Layer.merge(MemorySpends.layer(MemorySpends.empty()), MemoryUsage.layer(MemoryUsage.empty())))),
    ),
    (context) => ({ name: host, entries, fleet: Context.get(context, FleetStore), spends: Context.get(context, SpendStore), usage: Context.get(context, UsageStore), worth: Context.get(context, Worth) }),
  )
type Host = Effect.Success<ReturnType<typeof hostOf>>

/** What `host` reports at `now`, from its own store. */
const reportOf = (host: Host, now: number) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now)
    return report(yield* host.fleet.read, host.name, now, 10 * 60_000, [], [])
  })

/** A host's fleet takes `peer`'s report, as the pool does when it reads one. */
const take = (fleet: FleetStore["Service"], peer: string, taken: Report) =>
  fleet.record([PeerReported.make({ peer, report: taken, at: taken.at })], { starts: [], peers: { [peer]: { report: taken, seenAt: taken.at } } })

const world = worldOf({ seed: 21, periods: 2, truth: PRICED, whole: true })

/** What `host` learns of the laws' window, from `readings`, its own spends and what `peer` leaves on it. */
const learnedOn = (host: Host, readings: typeof world.readings, own: ReadonlyArray<Spend>, peer: Effect.Effect<void>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(world.now)
    yield* host.usage.record(readings)
    yield* host.spends.record(own)
    yield* peer
    return yield* host.worth.learned(WORTH_PROVIDER.id, WORTH_WINDOW)
  })

it.effect("two hosts' spends on one login give the rows one host's would", () =>
  Effect.gen(function* () {
    const [mine, theirs] = [world.spends.filter((_, index) => index % 2 === 0), world.spends.filter((_, index) => index % 2 === 1)]
    const peer = yield* hostOf("law-host-b")
    yield* peer.spends.record(theirs)
    const told = yield* reportOf(peer, world.now)
    expect(told.spends?.length).toBe(theirs.length)
    const alone = yield* learnedOn(yield* hostOf("law-host-a"), world.readings, world.spends, Effect.void)
    const here = yield* hostOf("law-host-a")
    const fleet = yield* learnedOn(here, world.readings, mine, take(here.fleet, "workbox", told))
    expect(alone.rates.length).toBeGreaterThan(0)
    expect(fleet).toEqual(alone)
  }).pipe(Effect.scoped))

it.effect("a report taken twice or out of order adds nothing, in the host's own SpendStore file", () =>
  Effect.gen(function* () {
    const path = (yield* Path.Path).join(yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "pool-fleet-" }), SpendStoreLive.FILE)
    const peer = yield* hostOf("law-host-b")
    yield* peer.spends.record(world.spends.slice(0, 5))
    const early = yield* reportOf(peer, world.now)
    // The bucket of the fifth spend grows before the later report.
    yield* peer.spends.record(world.spends.slice(5).map((spend, index) => Option.match(Option.liftPredicate(spend, () => index === 0), { onNone: () => spend, onSome: (first) => ({ ...first, at: world.spends[4].at + 1 }) })))
    const late = yield* reportOf(peer, world.now + OpenCodeFleet.OWN_FRESH_MS)
    const kept = (order: ReadonlyArray<Report>) =>
      Effect.gen(function* () {
        const context = yield* Layer.build(OpenCodeFleet.layer(pagedByOne(new Map()), OpenCodeFleet.authority()).pipe(Layer.provideMerge(SpendStoreLive.layer(path))))
        for (const each of order) yield* take(Context.get(context, FleetStore), "workbox", each)
        return yield* Context.get(context, SpendStore).since(WORTH_PROVIDER.id, 0)
      })
    const once = yield* kept([late])
    expect(once.map((spend) => spend.id)).toEqual((late.spends ?? []).map((spend) => spend.id))
    expect(yield* kept([late, early, late, early])).toEqual(once)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer)))

it.effect("a peer that tells no tokens by kind leaves a blind span: its intervals are marked and no rate moves", () =>
  Effect.gen(function* () {
    // The peer spent on the login between hours 3 and 4 of the first period: the meter rose more, and nobody here was told by how much.
    const [from, to] = [world.readings[3].at, world.readings[5].at]
    const risen = world.readings.map((reading) => Option.match(Option.liftPredicate(reading, () => reading.at >= world.readings[4].at && reading.at < world.readings[9].at), { onNone: () => reading, onSome: (late) => ({ ...late, reading: { ...late.reading, used: late.reading.used + 0.05 } }) }))
    const old = (at: number, since: number): Report => ({ host: "law-host-old", at, starts: [], readings: [], limits: { since, rows: [{ key: `${LAW_POOL}|${world.spends[0].account}|7d|${at + HOUR}`, sums: { big: { w: 1, raw: 1 } } }] } })
    const told = (host: Host) => Effect.andThen(take(host.fleet, "workbox", old(from + BUCKET_MS, from)), take(host.fleet, "workbox", old(to, from - HOUR)))
    const clean = yield* learnedOn(yield* hostOf("law-host-a"), world.readings, world.spends, Effect.void)
    const blindHere = yield* hostOf("law-host-a")
    const blind = yield* learnedOn(blindHere, risen, world.spends, told(blindHere))
    const markedHere = yield* hostOf("law-host-a")
    const marked = yield* learnedOn(markedHere, world.readings, world.spends, told(markedHere))
    expect(clean.unseen).toEqual([])
    expect(blind.unseen.map((row) => [row.from, row.to])).toEqual([[from, world.readings[4].at], [world.readings[4].at, to]])
    expect(blind.rates).toEqual(marked.rates)
    // A report that tells its tokens, however few, leaves none.
    const told2 = yield* hostOf("law-host-a")
    yield* take(told2.fleet, "workbox", { ...old(to, from), spends: [] })
    expect(yield* OpenCodeFleet.blind(pagedByOne(told2.entries))).toEqual([])
  }).pipe(Effect.scoped))

it.effect("the peer kept under its key holds no buckets: they are in the SpendStore", () =>
  Effect.gen(function* () {
    const here = yield* hostOf("law-host-a")
    yield* take(here.fleet, "workbox", { host: "law-host-b", at: world.now, starts: [], readings: [], spends: bucketsOf("law-host-b", world.spends.slice(0, 1), world.now) })
    expect(here.entries.get("fleet/peer/workbox")).toEqual({ report: { host: "law-host-b", at: world.now, starts: [], readings: [] }, seenAt: world.now })
    expect((yield* here.spends.since(WORTH_PROVIDER.id, 0)).length).toBe(1)
  }).pipe(Effect.scoped))
