// The fleet: the other hosts we own that spend the same accounts (this Mac and
// the workbox). A provider's reading is account-wide, but it lags: an agent
// admitted a minute ago has spent next to nothing yet, so a wave of starts on
// one host is invisible to the other's pace until the readings catch up. Each
// host records the agents it admits, reads its peers' reports, and its pace
// counts every start in the fleet that has not settled into a reading yet.
//
// The Fleet decider holds this host's starts and the newest report of each
// peer, or since when and why it cannot be read. OpenCode runs the plugin once
// per directory it serves, so the state is kept where every one of them reads
// it (the FleetStore, in the plugin's storage): a start admitted in one
// project counts on the pace in all of them, and the report a peer reads is
// the host's whole.
import { Array as Arr, DateTime, Effect, Match, Option, Order, Schema } from "effect"
import type { Decider } from "@dotfiles/decider/decider"
import { REPORT_FIELDS } from "./provider/catalog.ts"
import { AccountId, PEER_SKEW_MS, Spend, type Tokens } from "./provider/domain.ts"
import { type PeerStatus, Report, type SharedReading, Start } from "./status.ts"

/** How long a start is kept at all; it counts on the pace only for the settle time. */
export const KEEP_MS = 8 * 24 * 60 * 60_000

/** A peer's report may be stamped this far ahead of this host's clock and still count (provider/domain.ts `PEER_SKEW_MS`). */
export const SKEW_MS = PEER_SKEW_MS

export const Missed = Schema.Struct({ since: Schema.Number, message: Schema.String, answered: Schema.optionalKey(Schema.Literal(true)) })
export type Missed = typeof Missed.Type

/** One peer: its newest report and when it came, or since when it cannot be read, and when it was last asked. */
export const Peer = Schema.Struct({
  report: Schema.optionalKey(Report),
  seenAt: Schema.optionalKey(Schema.Number),
  missed: Schema.optionalKey(Missed),
  polledAt: Schema.optionalKey(Schema.Number),
})
export type Peer = typeof Peer.Type
export const Completion = Schema.Struct({ at: Schema.Finite, messageIDs: Schema.Array(Schema.String) })

/**
 * A child's run an orchestrator forced (orchestrate's `force` on its start): on `pool`, from `at`, until the run ends
 * (`EndForce`: the child handed back or was stopped; never a shutdown, a hold or a turn that waits on its own
 * background work). Its requests pass that pool's spend-evenly lines, the
 * month's and the week's, and nothing else; no other session and no other pool.
 */
export const ForcedRun = Schema.Struct({ pool: Schema.String, at: Schema.Finite })
export type ForcedRun = typeof ForcedRun.Type

/** What forced runs took on one pool in one UTC day: the forced starts, and the tokens their steps spent. */
export const ForcedTally = Schema.Struct({ starts: Schema.Finite, tokens: Schema.Finite })
export type ForcedTally = typeof ForcedTally.Type

export const FleetState = Schema.Struct({
  /** The agents this host admitted, oldest first. */
  starts: Schema.Array(Start),
  peers: Schema.Record(Schema.String, Peer),
  /** First terminal settlement, independently kept so a fast child can finish before it is bound. */
  completions: Schema.optionalKey(Schema.Record(Schema.String, Completion)),
  /** This host's own tokens by kind, as `bucketsOf` tells them to its peers; none while it keeps none or cannot read them. */
  spends: Schema.optionalKey(Schema.Array(Spend)),
  /** The runs forced now, by session (`ForcedRun`); this host's alone, never told to a peer. */
  forced: Schema.optionalKey(Schema.Record(Schema.String, ForcedRun)),
  /** Each UTC day's forced starts and tokens, by day (`YYYY-MM-DD`) and pool. */
  forcedDays: Schema.optionalKey(Schema.Record(Schema.String, Schema.Record(Schema.String, ForcedTally))),
})
export type FleetState = typeof FleetState.Type

export const empty: FleetState = { starts: [], peers: {} }

// ── RecordStart ──
// This host admitted a new agent on a provider.

export const RecordStart = Schema.TaggedStruct("RecordStart", {
  providerID: Schema.String,
  id: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  cost: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  sessionID: Schema.optionalKey(Schema.String),
})
export interface RecordStart extends Schema.Schema.Type<typeof RecordStart> {}

export const StartRecorded = Schema.TaggedStruct("StartRecorded", { start: Start })
export interface StartRecorded extends Schema.Schema.Type<typeof StartRecorded> {}

export const BindStart = Schema.TaggedStruct("BindStart", { id: Schema.String, sessionID: Schema.String })
export const StartBound = Schema.TaggedStruct("StartBound", { start: Start })
export const CompleteWork = Schema.TaggedStruct("CompleteWork", { sessionID: Schema.String, messageIDs: Schema.Array(Schema.String) })
export const WorkCompleted = Schema.TaggedStruct("WorkCompleted", { sessionID: Schema.String, completion: Completion })

/** The starts admitted at or before `before` are forgotten: they settled long ago. */
export const StartsExpired = Schema.TaggedStruct("StartsExpired", { before: Schema.Number })
export interface StartsExpired extends Schema.Schema.Type<typeof StartsExpired> {}

export declare namespace RecordStart {
  export type Rejections = never
}

// ── TakeReport ──
// A peer answered with its report. An older report than the one held changes nothing.

export const TakeReport = Schema.TaggedStruct("TakeReport", { peer: Schema.String, report: Report })
export interface TakeReport extends Schema.Schema.Type<typeof TakeReport> {}

/** The peer's newest report, read at `at`; it can be read again if it could not be. */
export const PeerReported = Schema.TaggedStruct("PeerReported", { peer: Schema.String, report: Report, at: Schema.Number })
export interface PeerReported extends Schema.Schema.Type<typeof PeerReported> {}

export declare namespace TakeReport {
  export type Rejections = never
}

// ── MissPeer ──
// A peer could not be read. Only the first miss of a run is recorded, so the
// host logs the change once; its last report still counts until it settles.

export const MissPeer = Schema.TaggedStruct("MissPeer", { peer: Schema.String, message: Schema.String, answered: Schema.optionalKey(Schema.Literal(true)) })
export interface MissPeer extends Schema.Schema.Type<typeof MissPeer> {}

export const PeerMissed = Schema.TaggedStruct("PeerMissed", { peer: Schema.String, at: Schema.Number, message: Schema.String, answered: Schema.optionalKey(Schema.Literal(true)) })
export interface PeerMissed extends Schema.Schema.Type<typeof PeerMissed> {}

export declare namespace MissPeer {
  export type Rejections = never
}

// ── ClaimPoll ──
// One of this host's plugin instances means to read a peer. A peer read less
// than `everyMs` ago is not read again, so the instances share the polling.

export const ClaimPoll = Schema.TaggedStruct("ClaimPoll", { peer: Schema.String, everyMs: Schema.Number })
export interface ClaimPoll extends Schema.Schema.Type<typeof ClaimPoll> {}

export const PollClaimed = Schema.TaggedStruct("PollClaimed", { peer: Schema.String, at: Schema.Number })
export interface PollClaimed extends Schema.Schema.Type<typeof PollClaimed> {}

export declare namespace ClaimPoll {
  export type Rejections = never
}

// ── ForceRun, EndForce, CountForced ──
// An orchestrator's forced start ran: its child's run is forced on the pool it landed on, and the day's forced starts on
// that pool count one more. A forced run ends with its run (the child handed back or was stopped); its steps' tokens count on
// its pool's day while it lasts.

export const ForceRun = Schema.TaggedStruct("ForceRun", { sessionID: Schema.String, pool: Schema.String })
export const RunForced = Schema.TaggedStruct("RunForced", { sessionID: Schema.String, run: ForcedRun, day: Schema.String, tally: ForcedTally })
export const EndForce = Schema.TaggedStruct("EndForce", { sessionID: Schema.String })
export const ForceEnded = Schema.TaggedStruct("ForceEnded", { sessionID: Schema.String })
export const CountForced = Schema.TaggedStruct("CountForced", { sessionID: Schema.String, pool: Schema.String, tokens: Schema.Finite })
export const ForcedCounted = Schema.TaggedStruct("ForcedCounted", { pool: Schema.String, day: Schema.String, tally: ForcedTally })

/** The UTC day of `at`, as the forced tally keys it. */
export const dayOf = (at: number): string => DateTime.formatIsoDateUtc(DateTime.makeUnsafe(at))

const NO_TALLY: ForcedTally = { starts: 0, tokens: 0 }
/** The tally of `pool` on `day`; none counted yet is zero. */
export const tallyOf = (state: FleetState, day: string, pool: string): ForcedTally => state.forcedDays?.[day]?.[pool] ?? NO_TALLY

/** The forced run of `sessionID` on `pool`, if one lasts: a run forced on another pool is none here. */
export const forcedOn = (state: FleetState, sessionID: string, pool: string): Option.Option<ForcedRun> =>
  Option.filter(Option.fromUndefinedOr(state.forced?.[sessionID]), (run) => run.pool === pool)

// ── The aggregate ──

export type Command = RecordStart | typeof BindStart.Type | typeof CompleteWork.Type | TakeReport | MissPeer | ClaimPoll | typeof ForceRun.Type | typeof EndForce.Type | typeof CountForced.Type
export type Event = StartRecorded | typeof StartBound.Type | typeof WorkCompleted.Type | StartsExpired | PeerReported | PeerMissed | PollClaimed | typeof RunForced.Type | typeof ForceEnded.Type | typeof ForcedCounted.Type

/** The forced-run commands: a forced start's run, its end, and its step's tokens. */
export type ForceCommand = typeof ForceRun.Type | typeof EndForce.Type | typeof CountForced.Type
const FORCE_COMMANDS: ReadonlySet<string> = new Set(["ForceRun", "EndForce", "CountForced"])
const forceCommand = (command: Command): command is ForceCommand => FORCE_COMMANDS.has(command._tag)

/** What a forced-run command decides at `now`, as `Fleet.decide` does (its events alone). */
export const forceEvents = (state: FleetState, command: ForceCommand, now: number): ReadonlyArray<Event> => {
  const day = dayOf(now)
  return Match.value(command).pipe(
    Match.tagsExhaustive({
      ForceRun: (force): ReadonlyArray<Event> => {
        const counted = tallyOf(state, day, force.pool)
        return [RunForced.make({ sessionID: force.sessionID, run: { pool: force.pool, at: now }, day, tally: { ...counted, starts: counted.starts + 1 } })]
      },
      EndForce: (end): ReadonlyArray<Event> => Option.match(Option.fromUndefinedOr(state.forced?.[end.sessionID]), {
        onNone: () => [],
        onSome: () => [ForceEnded.make({ sessionID: end.sessionID })],
      }),
      CountForced: (count): ReadonlyArray<Event> => {
        if (Option.isNone(forcedOn(state, count.sessionID, count.pool)) || !(count.tokens > 0)) return []
        const counted = tallyOf(state, day, count.pool)
        return [ForcedCounted.make({ pool: count.pool, day, tally: { ...counted, tokens: counted.tokens + count.tokens } })]
      },
    }),
  )
}

export const Fleet: Decider<FleetState, Command, Event> = {
  initial: empty,
  decide: (state, command, now) => {
    if (forceCommand(command)) return Effect.succeed(forceEvents(state, command, now))
    switch (command._tag) {
      case "RecordStart": {
        if (Option.exists(Option.fromUndefinedOr(command.id), (id) => state.starts.some((start) => start.id === id))) return Effect.succeed([])
        const { _tag, ...fields } = command
        const recorded = StartRecorded.make({ start: { ...fields, at: now } })
        const before = now - KEEP_MS
        return Effect.succeed(state.starts.some((start) => start.at <= before) ? [recorded, StartsExpired.make({ before })] : [recorded])
      }
      case "BindStart": {
        const found = state.starts.find((start) => start.id === command.id)
        return Effect.succeed(Option.match(Option.fromUndefinedOr(found), {
          onNone: () => [],
          onSome: (start) => {
            if (start.sessionID === command.sessionID) return []
            return [StartBound.make({ start: { ...start, sessionID: command.sessionID } })]
          },
        }))
      }
      case "CompleteWork": {
        const held = Option.fromUndefinedOr(state.completions).pipe(Option.flatMap((all) => Option.fromUndefinedOr(all[command.sessionID])))
        if (Option.isSome(held)) return Effect.succeed([])
        return Effect.succeed([WorkCompleted.make({ sessionID: command.sessionID, completion: { at: now, messageIDs: command.messageIDs } })])
      }
      case "TakeReport": {
        const held = state.peers[command.peer]
        const stale = held?.report !== undefined && held.missed === undefined && command.report.at <= held.report.at
        return Effect.succeed(stale ? [] : [PeerReported.make({ peer: command.peer, report: command.report, at: now })])
      }
      case "MissPeer": {
        const held = state.peers[command.peer]?.missed
        const at = Option.getOrElse(Option.map(Option.fromUndefinedOr(held), (each) => each.since), () => now)
        const answered = Option.match(Option.fromUndefinedOr(command.answered), { onNone: () => ({}), onSome: (value) => ({ answered: value }) })
        return Effect.succeed(
          held === undefined || held.answered !== command.answered
            ? [PeerMissed.make({ peer: command.peer, at, message: command.message, ...answered })]
            : [],
        )
      }
      case "ClaimPoll": {
        const polledAt = state.peers[command.peer]?.polledAt
        return Effect.succeed(polledAt === undefined || polledAt <= now - command.everyMs ? [PollClaimed.make({ peer: command.peer, at: now })] : [])
      }
    }
  },
  evolve: (state, event) => {
    switch (event._tag) {
      case "StartRecorded":
        return { ...state, starts: [...state.starts, event.start] }
      case "StartBound":
        return { ...state, starts: state.starts.map((start) => {
          if (start.id === event.start.id) return event.start
          return start
        }) }
      case "WorkCompleted":
        return { ...state, completions: { ...state.completions, [event.sessionID]: event.completion } }
      case "StartsExpired":
        return { ...state, starts: state.starts.filter((start) => start.at > event.before), ...Option.match(Option.fromUndefinedOr(state.completions), { onNone: () => ({}), onSome: (all) => ({ completions: Object.fromEntries(Object.entries(all).filter(([, completion]) => completion.at > event.before)) }) }) }
      case "PeerReported": {
        const polledAt = state.peers[event.peer]?.polledAt
        const peer = { report: event.report, seenAt: event.at, ...(polledAt === undefined ? {} : { polledAt }) }
        return { ...state, peers: { ...state.peers, [event.peer]: peer } }
      }
      case "PollClaimed":
        return { ...state, peers: { ...state.peers, [event.peer]: { ...state.peers[event.peer], polledAt: event.at } } }
      case "RunForced": {
        // A forced run is the newest of its session's; days and runs older than KEEP_MS are forgotten with it.
        const kept = keptForced(state, event.run.at)
        return { ...withTally(kept, event.day, event.run.pool, event.tally), forced: { ...kept.forced, [event.sessionID]: event.run } }
      }
      case "ForceEnded": {
        const { [event.sessionID]: _ended, ...forced } = state.forced ?? {}
        return { ...state, forced }
      }
      case "ForcedCounted":
        return withTally(state, event.day, event.pool, event.tally)
      case "PeerMissed": {
        const { missed: _missed, ...peer } = state.peers[event.peer] ?? {}
        const answered = Option.match(Option.fromUndefinedOr(event.answered), { onNone: () => ({}), onSome: (value) => ({ answered: value }) })
        return { ...state, peers: { ...state.peers, [event.peer]: { ...peer, missed: { since: event.at, message: event.message, ...answered } } } }
      }
    }
  },
}

/** The forced runs and days of `state` still kept at `now`: none older than KEEP_MS (a run whose end was lost goes then). */
export const keptForced = (state: FleetState, now: number): FleetState => {
  const first = dayOf(now - KEEP_MS)
  return {
    ...state,
    ...Option.match(Option.fromUndefinedOr(state.forced), { onNone: () => ({}), onSome: (runs) => ({ forced: Object.fromEntries(Object.entries(runs).filter(([, run]) => run.at > now - KEEP_MS)) }) }),
    ...Option.match(Option.fromUndefinedOr(state.forcedDays), { onNone: () => ({}), onSome: (days) => ({ forcedDays: Object.fromEntries(Object.entries(days).filter(([day]) => day >= first)) }) }),
  }
}

/** The state with `pool`'s tally on `day` set to `tally`. */
const withTally = (state: FleetState, day: string, pool: string, tally: ForcedTally): FleetState =>
  ({ ...state, forcedDays: { ...state.forcedDays, [day]: { ...state.forcedDays?.[day], [pool]: tally } } })

// ── Reads ──

/** Whether `start` still counts at `now`: admitted within the settle time, and not from a clock too far ahead. */
const unsettled = (start: Start, now: number, settleMs: number) => start.at > now - settleMs && start.at <= now + SKEW_MS

/** This host's own starts that still count. */
export const ownStarts = (state: FleetState, now: number, settleMs: number): ReadonlyArray<Start> =>
  state.starts.filter((start) => unsettled(start, now, settleMs))

/** Every start in the fleet that still counts: this host's and each peer's last report's. */
export const inflight = (state: FleetState, now: number, settleMs: number): ReadonlyArray<Start> => [
  ...ownStarts(state, now, settleMs),
  ...Object.values(state.peers).flatMap((peer) => (peer.report?.starts ?? []).filter((start) => unsettled(start, now, settleMs))),
]

/** Each reporting provider's own record, under its id (the catalog's `REPORT_FIELDS`): what this host tells its peers about it. */
export type ReportRecords = Readonly<Partial<Record<keyof typeof REPORT_FIELDS, Schema.Json>>>

/**
 * What this host answers a peer: its own starts that still count, the
 * provider of each of its sessions busy now (`busy`), its readings, and each
 * reporting provider's own record under its id (the catalog's `REPORT_FIELDS`).
 */
export const report = (
  state: FleetState,
  host: string,
  now: number,
  settleMs: number,
  readings: ReadonlyArray<SharedReading>,
  busy: ReadonlyArray<string>,
  records: ReportRecords = {},
): Report => {
  const base: Report = { host, at: now, starts: ownStarts(state, now, settleMs), busy, readings, ...Option.match(Option.fromUndefinedOr(state.spends), { onNone: () => ({}), onSome: (spends) => ({ spends }) }) }
  for (const [id, held] of Object.entries(records)) {
    const record = Option.fromNullishOr(held)
    if (id in REPORT_FIELDS && Option.isSome(record)) Object.assign(base, { [id]: record.value })
  }
  return base
}

/** A peer's busy sessions count while its last report came within this long: a peer that stops answering runs nothing known. */
export const BUSY_FRESH_MS = 10 * 60_000

/**
 * The agents running across the fleet now: the provider of every session busy
 * on this host (`own`) and in each peer's last report, while that report is
 * fresh (BUSY_FRESH_MS), and the hosts they run on (this one always counts).
 * A session running for hours counts as long as it is busy, however long ago
 * it started.
 */
export const running = (state: FleetState, own: ReadonlyArray<string>, now: number) => {
  const peers = Object.values(state.peers).map((peer) =>
    Option.match(
      Option.filter(Option.fromUndefinedOr(peer.seenAt), (at) => at > now - BUSY_FRESH_MS),
      { onNone: () => [], onSome: () => peer.report?.busy ?? [] },
    ),
  )
  return { busy: [...own, ...peers.flat()], hosts: 1 + peers.filter((busy) => busy.length > 0).length }
}

/** Each peer as the pane draws it, in the order `names` lists them. */
export const peers = (state: FleetState, names: ReadonlyArray<string>, now: number, settleMs: number): ReadonlyArray<PeerStatus> =>
  names.map((name) => {
    const peer = state.peers[name]
    return {
      name,
      ...(peer?.report === undefined ? {} : { host: peer.report.host }),
      ...(peer?.seenAt === undefined ? {} : { seenAt: peer.seenAt }),
      starts: (peer?.report?.starts ?? []).filter((start) => unsettled(start, now, settleMs)).length,
      ...(peer?.missed === undefined ? {} : { missed: peer.missed }),
    }
  })

// ── The tokens a host tells its peers ──
// A host's spends reach its other hosts, so an interval on a shared login has
// every host's tokens by kind. Not a list of messages but buckets: per login
// and family, the tokens by kind of each 5-minute bucket of the last day. A
// bucket is a spend under `<host>:<login>:<family>:<bucket start>` at the
// bucket's end; it grows while the host spends in it, and the SpendStore keeps
// the fuller copy, so a report taken twice or out of order adds nothing.

/** One bucket's length. */
export const BUCKET_MS = 5 * 60_000
/** How far back a report's buckets reach: at most this over BUCKET_MS (288) per login and family. */
export const BUCKETS_KEEP_MS = 24 * 60 * 60_000

const bucketSuffix = (account: string, family: string, start: number) => `:${account}:${family}:${start}`

/** Whether a kept spend is a bucket some host told: its id is a host's and names its own login, family and start, and its time is that bucket's end. */
export const isBucket = (spend: Spend): boolean => {
  const suffix = bucketSuffix(spend.account, spend.family, spend.at - BUCKET_MS)
  return spend.at % BUCKET_MS === 0 && spend.id.endsWith(suffix) && spend.id.length > suffix.length
}

const NONE: Tokens = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }
const plus = (left: Tokens, right: Tokens): Tokens => ({
  input: left.input + right.input,
  cacheWrite: left.cacheWrite + right.cacheWrite,
  cacheRead: left.cacheRead + right.cacheRead,
  output: left.output + right.output,
})

/**
 * The buckets `host` tells its peers at `now`: its own spends (never a
 * bucket another host told) summed by kind per provider, login, family and
 * 5-minute bucket, of the buckets that start in the last BUCKETS_KEEP_MS and
 * no spend later than `now`. Oldest first, then by id.
 */
export const bucketsOf = (host: string, spends: ReadonlyArray<Spend>, now: number): ReadonlyArray<Spend> => {
  const buckets = new Map<string, Spend>()
  for (const spend of spends) {
    const start = Math.floor(spend.at / BUCKET_MS) * BUCKET_MS
    if (isBucket(spend) || spend.at > now || start <= now - BUCKETS_KEEP_MS) continue
    const id = `${host}${bucketSuffix(spend.account, spend.family, start)}`
    const held = Option.fromUndefinedOr(buckets.get(`${spend.provider}|${id}`))
    buckets.set(`${spend.provider}|${id}`, {
      id,
      provider: spend.provider,
      account: spend.account,
      family: spend.family,
      at: start + BUCKET_MS,
      tokens: Option.match(held, { onNone: () => plus(NONE, spend.tokens), onSome: (bucket) => plus(bucket.tokens, spend.tokens) }),
    })
  }
  return Arr.sort(buckets.values(), Order.combine(Order.mapInput(Order.Number, (bucket: Spend) => bucket.at), Order.mapInput(Order.String, (bucket: Spend) => bucket.id)))
}

/** The buckets a peer's report tells, each one the reporting host's own and within the report's bound; none from a host older than the field. */
export const bucketsFrom = (report: Report): ReadonlyArray<Spend> =>
  (report.spends ?? []).filter((spend) => isBucket(spend) && spend.id.startsWith(`${report.host}:`) && spend.at - BUCKET_MS > report.at - BUCKETS_KEEP_MS)

/** A span of a login of the pool `pool` in which a peer sent without telling its tokens by kind. */
export interface BlindSpan {
  readonly pool: string
  readonly account: AccountId
  readonly from: number
  readonly to: number
}

/**
 * The blind spans a peer's report gives: a report with sums on a login (its
 * `limits` rows) but no `spends` field comes from a host older than the
 * field, so what it spent on that login from its previous report (`since`,
 * else the report's own tally start) to this one cannot be counted. A report
 * with the field, or with no sums, gives none.
 */
export const blindOf = (report: Report, since: Option.Option<number>): ReadonlyArray<BlindSpan> => {
  return Option.match(Option.filter(Option.fromUndefinedOr(report.limits), () => Option.isNone(Option.fromUndefinedOr(report.spends))), {
    onNone: () => [],
    onSome: (limits) => {
      const from = Option.getOrElse(since, () => limits.since)
      const logins = new Map<string, BlindSpan>()
      for (const { key } of limits.rows) {
        const [pool = "", credentialID = ""] = key.split("|")
        if (pool !== "" && credentialID !== "" && from < report.at) logins.set(`${pool}|${credentialID}`, { pool, account: AccountId.make(credentialID), from, to: report.at })
      }
      return [...logins.values()]
    },
  })
}
