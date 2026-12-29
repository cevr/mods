// What a start would get now, per provider and model, for an orchestrator to read before it starts a subagent or when
// a held notice reaches it: the `pool_available` tool. The verdicts are the pool's own launch decision asked and not
// taken (model.ts `available`: the pace and the launch queue on the evidence the pool holds, nothing read or
// recorded; an external agent's line held on an old reading begins the usage read that is due, and says so); this file
// only says them, compactly, with counts and shares and never a login's name, email, id or path.
// Pure: no clock, no I/O.
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { rest } from "@dotfiles/decider/sabbath"
import { Array as Arr, Match, Option, Schema } from "effect"
import { SkippedPeer, skippedPeersText } from "./provider/domain.ts"

/** The tool's name: a held notice names it. */
export const AVAILABLE_TOOL = "pool_available"

/** Its description, two sentences: every session's tool list carries it (with its input schema). */
export const AVAILABLE_DESCRIPTION =
  "What a subagent start on each pooled provider and model would get now: runs, or held (why, until when; a read begun: ask again), and the room left. Call it before starting a subagent on a paced provider, and when a held notice reaches you."

/** Its input: the models to ask of, as the caller names them (`<provider>/<model>`); none: those stepped on lately. */
export const AvailableToolInput = Schema.Struct({ models: Schema.optionalKey(Schema.Array(Schema.String)) })
export type AvailableToolInput = typeof AvailableToolInput.Type

/** How long an answer is kept: one build a minute at most (the owner's rule), dropped earlier when the pool changes. */
export const CACHE_MS = 60_000

/** What the tool says when the pool gives no answer within its bound. */
export const NOT_ANSWERING = "pool not answering: no answer within 1 s; start as usual, the start's own pace still decides"

/** What a start of one model would get now: it runs (unpaced: no pool counts it), it is held, or it waits on a read. */
export const Verdict = Schema.TaggedUnion({
  Open: { unpaced: Schema.Boolean, skipped: Schema.optionalKey(Schema.Array(SkippedPeer)) },
  Held: { reason: Schema.String, until: Schema.Finite },
  /** The launch agreement cannot be had: a peer of the fleet gives no answer it can use, and no time opens that. */
  NoAgreement: { reason: Schema.String },
  Unknown: { why: Schema.String },
  /** The provider refuses the model from this host's region: no login or wait opens it; the mark lapses at `until`. */
  Unavailable: { learned: Schema.Finite, until: Schema.Finite },
})
export type Verdict = typeof Verdict.Type

export interface ModelAvailable {
  /** As the caller names it to tools.subagent: `<provider>/<model>`, or `<provider>/*` for any model without a window of its own. */
  readonly name: string
  readonly verdict: Verdict
}

/** One window across the pool's read logins: the mean share left, over how many logins. */
export interface WindowRoom {
  readonly name: string
  readonly left: number
  readonly read: number
}

/** One pool as `available` sees it: counts and shares only. */
export interface PoolAvailable {
  readonly pool: string
  readonly logins: number
  /** Logins neither held nor signed out. */
  readonly usable: number
  readonly windows: ReadonlyArray<WindowRoom>
  /** When its oldest kept reading was taken; none when no login is read. */
  readonly readAt: Option.Option<number>
  /** Agents running on it now, across the fleet. */
  readonly running: number
  /** Its week's mean used share minus its even line: above 0 spent ahead of the even pace, below behind it. */
  readonly weekly: Option.Option<number>
  readonly models: ReadonlyArray<ModelAvailable>
  /** Why this pool could not be read within its bound (slow or failed); its start still decides. */
  readonly unread?: string
}

/** One pool whose source was slow or failed within its bound: other providers are still answered. */
export const unreadPool = (pool: string, why: string): PoolAvailable => ({
  pool, logins: 0, usable: 0, windows: [], readAt: Option.none(), running: 0, weekly: Option.none(), models: [], unread: why,
})

/** One host side whose source was slow or failed within its bound: other providers are still answered. */
export const unreadSide = (name: string, why: string): AvailableLines => ({
  lines: [`${name}: unread (${why}; its start decides)`],
  ends: [],
})

/** Whether any provider in `built` could not be read: a partial answer is not cached for a full minute. */
export const hasUnread = (built: Built): boolean =>
  built.pools.some((pool) => Option.isSome(Option.fromUndefinedOr(pool.unread))) ||
  built.more.some((line) => line.includes(": unread ("))

/** What an answer is built of, but the time it is read at. */
export interface Built {
  readonly builtAt: number
  /** When the Sabbath rest ends, while it is on. */
  readonly sabbath: Option.Option<number>
  readonly pools: ReadonlyArray<PoolAvailable>
  /** Providers configured with no pool login here: their starts run unpaced. */
  readonly unpaced: ReadonlyArray<string>
  /** Other providers' lines (a host side's), already in counts and shares. */
  readonly more: ReadonlyArray<string>
  /** When a hold in `more` ends by itself. */
  readonly moreEnds: ReadonlyArray<number>
}

/** A host side's lines of the answer (an external agent's), and the time a hold in them ends. */
export interface AvailableLines {
  readonly lines: ReadonlyArray<string>
  readonly ends: ReadonlyArray<number>
}

/** A model named `<provider>/<model>` as the pool asks of it; a name with no provider is not one it can ask. */
export const parseModel = (name: string): Option.Option<{ readonly providerID: string; readonly model: string }> =>
  Option.map(Option.liftPredicate(name.indexOf("/"), (at) => at > 0 && at < name.length - 1), (at) => ({ providerID: name.slice(0, at), model: name.slice(at + 1) }))

/** When the Sabbath rest (the one definition every mod shares) ends, while it is on at `now`. */
export const sabbathEnd = (now: number): Option.Option<number> => Option.map(Option.liftPredicate(rest(now), (span) => span.on), (span) => span.end)

/** A time as the answer says it: absolute, in the notices' zone. */
export const timeText = (at: number): string => formatNotificationTime(at)

const pct = (share: number) => `${Math.round(Math.max(0, Math.min(1, share)) * 100)}%`
const ago = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  const m = Math.round(s / 60)
  return Match.value(s).pipe(
    Match.when((seconds) => seconds < 120, () => `${s} s`),
    Match.when(() => m < 120, () => `${m} min`),
    Match.orElse(() => `${Math.round(m / 60)} h`),
  )
}

const verdictText = (verdict: Verdict): string =>
  Verdict.match(verdict, {
    Open: ({ unpaced, skipped }) =>
      `runs${Match.value(unpaced).pipe(Match.when(true, () => " (unpaced)"), Match.orElse(() => ""))}${Option.match(Option.flatMap(Option.fromUndefinedOr(skipped), skippedPeersText), { onNone: () => "", onSome: (passed) => `; ${passed}` })}`,
    Held: ({ reason, until }) => `held until ${timeText(until)}: ${reason}`,
    NoAgreement: ({ reason }) => `HELD: ${reason}; no time opens it, only that peer answering again or the owner's yes to go on without it`,
    Unknown: ({ why }) => `unknown: ${why}`,
    Unavailable: ({ learned }) => `unavailable from this host (region), learned ${timeText(learned)}; no login or wait changes that: use another model or another host`,
  })

const paceText = (gap: number) =>
  `${Math.abs(Math.round(gap * 100))} pts ${Match.value(gap).pipe(Match.when((ahead) => ahead > 0, () => "ahead of"), Match.orElse(() => "behind"))} even weekly pace`

const poolText = (pool: PoolAvailable, now: number): ReadonlyArray<string> => {
  if (Option.isSome(Option.fromUndefinedOr(pool.unread))) return [`${pool.pool}: unread (${pool.unread}; its start decides)`]
  const room = [
    `${pool.usable}/${pool.logins} logins usable`,
    ...pool.windows.map((window) => `${window.name} ${pct(window.left)} left`),
    ...Option.toArray(Option.map(pool.readAt, (at) => `read ${ago(now - at)} ago`)),
    `${pool.running} running`,
    ...Option.toArray(Option.map(pool.weekly, paceText)),
  ]
  return [`${pool.pool}: ${room.join(", ")}`, ...groupModels(pool.models).map((group) => `  ${group.names.join(", ")}: ${group.text}`)]
}

/** Models that would get one same verdict, said once: each verdict's text with the models it holds for, first seen first. */
export const groupModels = (models: ReadonlyArray<ModelAvailable>): ReadonlyArray<{ readonly names: ReadonlyArray<string>; readonly text: string }> =>
  models.reduce<ReadonlyArray<{ readonly names: ReadonlyArray<string>; readonly text: string }>>((groups, model) => {
    const text = verdictText(model.verdict)
    const at = groups.findIndex((group) => group.text === text)
    return Match.value(at).pipe(
      Match.when(-1, () => [...groups, { names: [model.name], text }]),
      Match.orElse(() => groups.map((group, index) => Match.value(index === at).pipe(Match.when(true, () => ({ names: [...group.names, model.name], text })), Match.orElse(() => group)))),
    )
  }, [])

/** The answer's text at `now`: one line a pool and one a model, the Sabbath as one line for everything. */
export const availableText = (built: Built, now: number): string =>
  [
    `as of ${timeText(built.builtAt)} (${ago(now - built.builtAt)} ago)`,
    ...Option.toArray(Option.map(built.sabbath, (end) => `Sabbath: every start is held until ${timeText(end)}`)),
    ...built.pools.flatMap((pool) => poolText(pool, now)),
    ...built.unpaced.map((provider) => `${provider}/*: runs (unpaced: no pool login here)`),
    ...built.more,
    "best: the pool keeps no ranking across providers",
  ].join("\n")

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu
const PATH = /(?:~|\/(?:Users|home|private|var|tmp))\/\S*/gu
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")

/**
 * `text` with every name in `names` (a login's credential id, its label), as a whole word, said as "a login", and every email and
 * home or temp path removed: a hold's reason may name them, and the answer carries counts and shares only.
 */
export const scrub = (text: string, names: ReadonlyArray<string>): string => {
  const known = Arr.dedupe(names.flatMap((name) => [name, name.replace(/^[a-z]+:/u, "")]).filter((name) => name.length > 0))
    .toSorted((left, right) => right.length - left.length)
  const named = known.reduce((said, name) => said.replace(new RegExp(`(?<![\\p{L}\\p{N}_-])${escape(name)}(?![\\p{L}\\p{N}_-])`, "gu"), "a login"), text)
  return named.replace(EMAIL, "a login").replace(PATH, "a path")
}

/** A built answer, kept for `CACHE_MS`. */
export interface Cached {
  /** The question it answers: the models asked of. */
  readonly key: string
  /** The pool's change count when it was built (model.ts `changes`). */
  readonly changes: number
  /** The first time a verdict in it ends by itself (a hold's end, the Sabbath's); none when none does. */
  readonly endsAt: Option.Option<number>
  readonly built: Built
}

/** The first hold's end in an answer, or the Sabbath's end. */
export const endsAt = (built: Built): Option.Option<number> =>
  Arr.match([
    ...Option.toArray(built.sabbath),
    ...built.moreEnds,
    ...built.pools.flatMap((pool) => pool.models.flatMap((model) =>
      Verdict.match(model.verdict, { Open: () => [], Held: ({ until }) => [until], NoAgreement: () => [], Unknown: () => [], Unavailable: ({ until }) => [until] }))),
  ], { onEmpty: () => Option.none(), onNonEmpty: (ends) => Option.some(Math.min(...ends)) })

/** Whether `cached` still answers `key` at `now`: within the minute, no change since, and no hold in it ended. */
export const stillFresh = (cached: Cached, key: string, now: number, changes: number): boolean =>
  cached.key === key && now - cached.built.builtAt < CACHE_MS && changes === cached.changes && !Option.exists(cached.endsAt, (at) => now >= at)
