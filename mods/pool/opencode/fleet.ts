// The fleet in the plugin's storage, which OpenCode keeps once per host (its
// key-value table), so every instance of the plugin, one per directory the
// server serves, reads the same fleet. One key per start, so two instances
// recording at once both keep theirs, and one per peer:
// `fleet/start/<at, 15 digits>/<random>` and `fleet/peer/<name, URI-encoded>`.
// A peer's report that tells no tokens by kind leaves its blind spans, one key
// per peer and login: `fleet/blind/<peer>/<pool|login>`, each URI-encoded.
// A forced run (fleet.ts `ForcedRun`) is one key per session, `fleet/forced/<session>`, gone when its run ends; each
// day's forced tally one key per day and pool, `fleet/forced-day/<YYYY-MM-DD>/<pool>` (URI-encoded).
import { Clock, Effect, Layer, Option, Random, Schema, Semaphore } from "effect"
import { type BlindSpan, blindOf, BUCKETS_KEEP_MS, bucketsFrom, bucketsOf, Completion, type Event, ForcedRun, ForcedTally, type FleetState, keptForced, Peer } from "../fleet.ts"
import { AccountId, type ProviderId, type Spend, USAGE_RETAIN_MS } from "../provider/domain.ts"
import { SpendStore } from "../provider/service.ts"
import { FleetStore, LaunchStoreUnavailable } from "../service.ts"
import { Start } from "../status.ts"
import { PAGE, type Storage } from "./ledger.ts"

const STARTS = "fleet/start/"

/**
 * A start's own key part, a version 4 UUID drawn from the host's random (a
 * seeded one on the simulated host): two starts at one instant on two
 * instances keep apart.
 */
const startId = Effect.all(Array.from({ length: 4 }, () => Random.nextIntBetween(0, 0xffff_ffff))).pipe(
  Effect.map((words) => {
    const hex = words.map((word) => word.toString(16).padStart(8, "0")).join("")
    const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
  }),
)
const PEERS = "fleet/peer/"
const COMPLETIONS = "fleet/completed/"
const BLIND = "fleet/blind/"
const FORCED = "fleet/forced/"
const FORCED_DAYS = "fleet/forced-day/"
const forcedKey = (sessionID: string) => `${FORCED}${encodeURIComponent(sessionID)}`
const forcedDayKey = (day: string, pool: string) => `${FORCED_DAYS}${day}/${encodeURIComponent(pool)}`
const blindKey = (peer: string, pool: string, account: string) => `${BLIND}${encodeURIComponent(peer)}/${encodeURIComponent(`${pool}|${account}`)}`

/** One peer's blind spans on one login, merged where they meet, the newest last. */
const BlindSpans = Schema.Struct({
  pool: Schema.String,
  account: AccountId,
  spans: Schema.Array(Schema.Struct({ from: Schema.Finite, to: Schema.Finite })),
})
const decodeBlind = Schema.decodeUnknownOption(BlindSpans)
const encodeBlind = Schema.encodeSync(BlindSpans)

/** How long this host's own buckets read from its SpendStore serve the fleet state: a report a few seconds behind tells the same buckets a little smaller, which the peer's store replaces. */
export const OWN_FRESH_MS = 30_000

/** What a store that tells this host's tokens to its peers needs: the host's name the buckets are kept under, and the providers whose spends it tells. */
export interface Telling {
  readonly host: string
  readonly providers: ReadonlyArray<ProviderId>
}
const reservationKey = (id: string) => `${STARTS}id/${encodeURIComponent(id)}`

const atKey = (at: number) => String(Math.max(0, Math.floor(at))).padStart(15, "0")
const peerKey = (name: string) => `${PEERS}${encodeURIComponent(name)}`

const decodeStart = Schema.decodeUnknownOption(Start)
const decodePeer = Schema.decodeUnknownOption(Peer)
const encodeStart = Schema.encodeSync(Start)
const encodePeer = Schema.encodeSync(Peer)

/** Every entry under `prefix`, in key order. */
const scanAll = (storage: Storage, prefix: string) =>
  Effect.gen(function* () {
    const entries: Array<{ readonly key: string; readonly value: unknown }> = []
    let after: string | undefined
    do {
      const page = yield* storage.scan({ prefix, ...(after === undefined ? {} : { after }), limit: PAGE })
      entries.push(...page.entries)
      after = page.next
    } while (after !== undefined)
    return entries
  })

export const authority = () => Semaphore.makeUnsafe(1)

/** Every blind span a peer's report left on this host, of every peer and login; none while the storage cannot be read. */
export const blind = (storage: Storage): Effect.Effect<ReadonlyArray<BlindSpan>> =>
  scanAll(storage, BLIND).pipe(
    Effect.map((entries) =>
      entries.flatMap(({ value }) =>
        Option.match(decodeBlind(value), {
          onNone: () => [],
          onSome: (held) => held.spans.map((span) => ({ pool: held.pool, account: held.account, from: span.from, to: span.to })),
        }),
      ),
    ),
    Effect.catchCause(() => Effect.succeed([])),
  )

/** `spans` with `span` folded in: one span where two meet, none older than USAGE_RETAIN_MS before the newest. */
const joined = (spans: ReadonlyArray<{ readonly from: number; readonly to: number }>, span: { readonly from: number; readonly to: number }) => {
  const all = [...spans, span].sort((left, right) => left.from - right.from)
  const merged: Array<{ from: number; to: number }> = []
  for (const each of all) {
    Option.match(Option.filter(Option.fromUndefinedOr(merged.at(-1)), (last) => each.from <= last.to), {
      onNone: () => void merged.push({ from: each.from, to: each.to }),
      onSome: (last) => void (last.to = Math.max(last.to, each.to)),
    })
  }
  const newest = Math.max(...merged.map((each) => each.to))
  return merged.filter((each) => each.to >= newest - USAGE_RETAIN_MS)
}

/**
 * The fleet over the plugin's storage. With the host's SpendStore in context,
 * a peer's buckets are kept in it and a peer that tells none leaves its blind
 * spans; with `telling` too, the state read carries this host's own buckets
 * (fleet.ts `bucketsOf`), which the report tells its peers.
 */
export const layer = (storage: Storage, lock = authority(), telling?: Telling) =>
  Layer.effect(FleetStore, Effect.map(Effect.serviceOption(SpendStore), (spendStore) => make(storage, lock, spendStore, Option.fromUndefinedOr(telling))))

const make = (storage: Storage, lock: Semaphore.Semaphore, spendStore: Option.Option<SpendStore["Service"]>, telling: Option.Option<Telling>) => {
  let own: Option.Option<{ readonly at: number; readonly buckets: ReadonlyArray<Spend> }> = Option.none()
  /** This host's own buckets now, read again past OWN_FRESH_MS; none while it tells none or its spends cannot be read. */
  const ownBuckets = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const fresh = Option.filter(own, (held) => held.at <= now && held.at > now - OWN_FRESH_MS)
    if (Option.isSome(fresh)) return Option.some(fresh.value.buckets)
    return yield* Option.match(Option.all({ store: spendStore, telling }), {
      onNone: () => Effect.succeed(Option.none<ReadonlyArray<Spend>>()),
      onSome: ({ store, telling }) =>
        Effect.forEach(telling.providers, (provider) => store.since(provider, now - BUCKETS_KEEP_MS)).pipe(
          Effect.map((spends) => bucketsOf(telling.host, spends.flat(), now)),
          Effect.tap((buckets) => Effect.sync(() => (own = Option.some({ at: now, buckets })))),
          Effect.map(Option.some),
          Effect.catchCause(() => Effect.succeed(Option.none<ReadonlyArray<Spend>>())),
        ),
    })
  })
  /** What a peer's report leaves here: its buckets in the SpendStore, and its blind spans from its previous report kept before this one. */
  const takeReport = (peer: string, report: NonNullable<Peer["report"]>) =>
    Option.match(spendStore, {
      onNone: () => Effect.void,
      onSome: (store) => Effect.gen(function* () {
      const previous = (yield* scanAll(storage, peerKey(peer)))
        .filter(({ key }) => key === peerKey(peer))
        .flatMap(({ value }) => Option.toArray(Option.flatMap(decodePeer(value), (held) => Option.fromUndefinedOr(held.report?.at))))
      const since = Option.filter(Option.fromUndefinedOr(previous[0]), (at) => at < report.at)
      yield* store.record(bucketsFrom(report)).pipe(Effect.ignoreCause)
      for (const span of blindOf(report, since)) {
        const key = blindKey(peer, span.pool, span.account)
        const held = (yield* scanAll(storage, key)).filter((entry) => entry.key === key).flatMap(({ value }) => Option.toArray(decodeBlind(value)))
        const spans = joined(held[0]?.spans ?? [], { from: span.from, to: span.to })
        yield* storage.set(key, encodeBlind({ pool: span.pool, account: span.account, spans }))
      }
    }),
    })

  const starts = Effect.gen(function* () {
    const result: Array<Start> = []
    for (const { value } of yield* scanAll(storage, STARTS)) {
      const decoded = decodeStart(value)
      if (Option.isNone(decoded)) return yield* new LaunchStoreUnavailable({ message: "a launch reservation could not be decoded" })
      result.push(decoded.value)
    }
    return result
  }).pipe(Effect.mapError(() => new LaunchStoreUnavailable({ message: "launch reservations could not be read" })))
  /** The forced runs and the days' forced tallies the storage keeps; none of either leaves its key out. */
  const forcedOf = Effect.gen(function* () {
    const runs: Record<string, ForcedRun> = {}
    for (const { key, value } of yield* scanAll(storage, FORCED)) {
      const run = Schema.decodeUnknownOption(ForcedRun)(value)
      if (Option.isSome(run)) runs[decodeURIComponent(key.slice(FORCED.length))] = run.value
    }
    const days: Record<string, Record<string, ForcedTally>> = {}
    for (const { key, value } of yield* scanAll(storage, FORCED_DAYS)) {
      const tally = Schema.decodeUnknownOption(ForcedTally)(value)
      const named = key.slice(FORCED_DAYS.length).split("/")
      const [day = "", pool = ""] = named
      if (Option.isSome(tally) && named.length === 2) days[day] = { ...days[day], [decodeURIComponent(pool)]: tally.value }
    }
    const some = <A extends object>(each: A) => Option.liftPredicate(each, (found) => Object.keys(found).length > 0)
    return {
      ...Option.match(some(runs), { onNone: () => ({}), onSome: (forced) => ({ forced }) }),
      ...Option.match(some(days), { onNone: () => ({}), onSome: (forcedDays) => ({ forcedDays }) }),
    }
  })
  /** The forced keys the fleet no longer keeps at `now` (fleet.ts `keptForced`), removed. */
  const forgetForced = (now: number) => Effect.gen(function* () {
    const state: FleetState = { starts: [], peers: {}, ...yield* forcedOf }
    const kept = keptForced(state, now)
    const keptRuns = new Set(Object.keys({ ...kept.forced }))
    const keptDays = new Set(Object.keys({ ...kept.forcedDays }))
    for (const sessionID of Object.keys({ ...state.forced }).filter((id) => !keptRuns.has(id))) yield* storage.remove(forcedKey(sessionID))
    for (const [day, pools] of Object.entries({ ...state.forcedDays }).filter(([day]) => !keptDays.has(day)))
      for (const pool of Object.keys(pools)) yield* storage.remove(forcedDayKey(day, pool))
  })
  return FleetStore.of({
    withState: (operation) => lock.withPermits(1)(operation),
    starts,
    reserve: Effect.fn("FleetStore.reserve")(function* (start: Start) {
      const id = Option.fromUndefinedOr(start.id)
      if (Option.isNone(id)) return yield* new LaunchStoreUnavailable({ message: "a reservation needs a launch identity" })
      const existing = (yield* starts).find((held) => held.id === id.value)
      const held = Option.fromUndefinedOr(existing)
      if (Option.isSome(held)) return held.value
      yield* storage.set(reservationKey(id.value), encodeStart(start)).pipe(
        Effect.mapError(() => new LaunchStoreUnavailable({ message: "the launch reservation could not be written" })),
      )
      const confirmed = Option.fromUndefinedOr((yield* starts).find((held) => held.id === id.value))
      if (Option.isNone(confirmed)) return yield* new LaunchStoreUnavailable({ message: "the launch reservation was not read back" })
      return confirmed.value
    }),
    // A fleet that cannot be read is empty: the pace goes on with the readings alone.
    read: Effect.gen(function* () {
      const kept = yield* starts
      const completions: Record<string, typeof Completion.Type> = {}
      for (const { key, value } of yield* scanAll(storage, COMPLETIONS)) {
        const completed = Schema.decodeUnknownOption(Completion)(value)
        if (Option.isSome(completed)) completions[decodeURIComponent(key.slice(COMPLETIONS.length))] = completed.value
      }
      const peers: Record<string, Peer> = {}
      for (const { key, value } of yield* scanAll(storage, PEERS)) {
        const peer = Option.getOrUndefined(decodePeer(value))
        if (peer !== undefined) peers[decodeURIComponent(key.slice(PEERS.length))] = peer
      }
      const spends = Option.match(yield* ownBuckets, { onNone: () => ({}), onSome: (buckets) => ({ spends: buckets }) })
      const forced = yield* forcedOf
      if (Object.keys(completions).length > 0) return { starts: kept, peers, completions, ...spends, ...forced } satisfies FleetState
      return { starts: kept, peers, ...spends, ...forced } satisfies FleetState
    }).pipe(
      Effect.catchCause(() => Effect.succeed<FleetState>({ starts: [], peers: {} })),
      Effect.withSpan("FleetStore.read"),
    ),
    // A write that fails is lost: a start then counts on this instance's next read only if another kept it.
    record: Effect.fn("FleetStore.record")(function* (events: ReadonlyArray<Event>, state: FleetState) {
      for (const event of events) {
        const write = (() => {
          switch (event._tag) {
            case "StartRecorded":
              const identity = Option.fromUndefinedOr(event.start.id)
              if (Option.isSome(identity)) return storage.set(reservationKey(identity.value), encodeStart(event.start))
              return startId.pipe(Effect.flatMap((id) => storage.set(`${STARTS}${atKey(event.start.at)}/${id}`, encodeStart(event.start))))
            case "StartBound": {
              const id = Option.fromUndefinedOr(event.start.id)
              return Option.match(id, { onNone: () => Effect.void, onSome: (id) => storage.set(reservationKey(id), encodeStart(event.start)) })
            }
            case "WorkCompleted":
              return storage.set(`${COMPLETIONS}${encodeURIComponent(event.sessionID)}`, Schema.encodeSync(Completion)(event.completion))
            case "StartsExpired":
              return Effect.all([scanAll(storage, STARTS), scanAll(storage, COMPLETIONS)]).pipe(
                Effect.flatMap(([entries, completions]) =>
                  Effect.forEach(
                    [...entries.filter(({ value }) => Option.exists(decodeStart(value), (start) => start.at <= event.before)), ...completions.filter(({ value }) => Option.exists(Schema.decodeUnknownOption(Completion)(value), (completion) => completion.at <= event.before))],
                    ({ key }) => storage.remove(key),
                    { discard: true },
                  ),
                ),
              )
            case "PeerReported": {
              // A peer's buckets are kept in the SpendStore, not again under its key: the stored peer is its report without them.
              const peer = state.peers[event.peer]
              const { spends: _spends, ...report } = event.report
              return takeReport(event.peer, event.report).pipe(
                Effect.ignoreCause,
                Effect.andThen(Option.match(Option.fromUndefinedOr(peer), { onNone: () => Effect.void, onSome: (held) => storage.set(peerKey(event.peer), encodePeer({ ...held, report })) })),
              )
            }
            case "RunForced":
              return forgetForced(event.run.at).pipe(
                Effect.andThen(storage.set(forcedKey(event.sessionID), Schema.encodeSync(ForcedRun)(event.run))),
                Effect.andThen(storage.set(forcedDayKey(event.day, event.run.pool), Schema.encodeSync(ForcedTally)(event.tally))),
              )
            case "ForceEnded":
              return storage.remove(forcedKey(event.sessionID))
            case "ForcedCounted":
              return storage.set(forcedDayKey(event.day, event.pool), Schema.encodeSync(ForcedTally)(event.tally))
            case "PeerMissed":
            case "PollClaimed": {
              const peer = state.peers[event.peer]
              return peer === undefined ? Effect.void : storage.set(peerKey(event.peer), encodePeer(peer))
            }
          }
        })()
        yield* write.pipe(Effect.ignoreCause)
      }
    }),
  })
}
