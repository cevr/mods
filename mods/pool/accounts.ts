// What the pool reads of its accounts at a time: whether one is held, where a
// new run of a session goes, and each account's load and live sessions. Pure
// functions of the AccountPool aggregate's state and `now`, so the commands
// that decide by them and the status the plugin answers read the same rules.
//
// - A run (a session from its first request until it goes idle) is pinned to
//   one account. It leaves that account only when the account is held.
// - A new run of a session whose prompt cache still lives (for the pool's
//   cache life since its last request or step) stays on the cache's account:
//   moving it would write the whole prompt again on another account, since a
//   cache belongs to one account. It leaves only when that account is held:
//   room, load, live sessions and pace never move it.
// - Any other new run is placed by `rankPlacement`: held accounts last,
//   accounts at their 5-hour share after those with room, then the week that
//   would expire most unused at its reset first (placement.ts `expiring`),
//   then by recorded load and live sessions, and equal accounts by the
//   soonest weekly reset.
// - An account is held until the time its refusal names: a plan limit until
//   its window resets, a rate limit for its `retry-after`, a rejected token
//   until the host refreshes it, a failed sign-in for as long as the provider
//   says. A window read as exhausted holds it until that reset.
import { Match, Option, Schema } from "effect"
import type { AccountPoolState } from "./account-pool.ts"
import type { LaunchReservation } from "./launch-queue.ts"
import type { Grown } from "./lifetimes.ts"
import { rankPlacement, type PlacementSlot } from "./placement.ts"
import type { AccountStatus, Hold, SessionAccount } from "./status.ts"
import type { QuotaReading } from "./quota.ts"
export { DEFAULT_HOLD_MS } from "./hold.ts"

const MINUTE = 60_000

/** The window load and sessions are counted over. */
export const WINDOW_MS = 7 * 24 * 60 * MINUTE
/**
 * How long a session's prompt cache lives on the account it last used, unless
 * the pool is told otherwise (`Rules`): the placed provider's default lifetime.
 */
export const CACHE_LIFE_MS = 5 * MINUTE
/** A pin with no request for this long belongs to a run that stopped without going idle. */
export const PIN_IDLE_MS = 30 * MINUTE
/** The share of an account's 5-hour window a pool spends before the account has no room. */
export const FIVE_HOUR_SHARE = 0.9

/** What the pool's rules read from its settings. */
export interface Rules {
  /**
   * How long a session's prompt cache lives on the account it last used: the
   * provider's cache lifetime. A mark that carries its agent's own lifetime
   * (`Mark.lifeMs`) lives that long instead.
   */
  readonly cacheLifeMs: number
}

/** The rules of a pool told nothing: the placed provider's default cache lifetime. */
export const DEFAULT_RULES: Rules = { cacheLifeMs: CACHE_LIFE_MS }

/** Whether a mark of a session's cache still lives at `now`: for its own lifetime, else the provider's. */
export const cacheLives = (rules: Rules, mark: Mark, now: number): boolean => now - mark.at < (mark.lifeMs ?? rules.cacheLifeMs)

const UNIT_MS = { ms: 1, s: 1_000, m: MINUTE, h: 60 * MINUTE, d: 24 * 60 * MINUTE } as const

/**
 * An agent's own prompt-cache lifetime in ms, from the `request.settings.cacheTTL`
 * a plugin sets on it ("5m", "1h", models.dev's duration format; the
 * provider's auth plugin applies it in its `http.request` hook). Undefined for
 * anything else: the agent then keeps its provider's lifetime.
 */
export const ttlMs = (ttl: unknown): number | undefined => {
  if (typeof ttl !== "string") return undefined
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(ttl)
  if (match === null) return undefined
  const [, amount = "", unit = ""] = match
  const scale = unit === "ms" || unit === "s" || unit === "m" || unit === "h" || unit === "d" ? UNIT_MS[unit] : undefined
  const life = scale === undefined ? undefined : Number(amount) * scale
  return life === undefined || life <= 0 ? undefined : life
}

/** A lifetime in ms as `ttlMs` reads it: in its largest whole unit ("1h", "5m", "90s"). */
export const ttlOf = (ms: number): string => {
  const units = ["d", "h", "m", "s"] as const
  const unit = units.find((name) => ms % UNIT_MS[name] === 0)
  return unit === undefined ? `${ms}ms` : `${ms / UNIT_MS[unit]}${unit}`
}

/** What a model request is for; a session's newest request of each kind has its own account. */
export const RequestKind = Schema.Literals(["primary", "compaction", "title", "generate"])
export type RequestKind = typeof RequestKind.Type

/** One priced step of a run, as the ledger records it. */
export const Step = Schema.Struct({
  at: Schema.Number,
  sessionID: Schema.String,
  credentialID: Schema.String,
  /** USD. */
  cost: Schema.Number,
  /** The assistant message the step wrote, when the host named it; a ledger from before has none. */
  messageID: Schema.optionalKey(Schema.String),
  /** A keep-warm ping of the session's cache (the cache mod's), not a turn's step. */
  keepWarm: Schema.optionalKey(Schema.Literal(true)),
})
export type Step = typeof Step.Type

/**
 * Where a session's run, or its cache, is, and since when (epoch ms). A cache's
 * mark carries `lifeMs` when the agent that made the request keeps its cache
 * for its own lifetime (an orchestration role's 5 minutes, or the provider's
 * once the session outlived that); without it the cache lives the provider's
 * lifetime (`Rules.cacheLifeMs`). `outlived` marks a session that came back
 * after its agent's lifetime had passed but before the provider's had
 * (`requestCache`).
 */
export const Mark = Schema.Struct({
  credentialID: Schema.String,
  at: Schema.Number,
  lifeMs: Schema.optionalKey(Schema.Number),
  outlived: Schema.optionalKey(Schema.Boolean),
  /** The prompt the session's newest step sent (input, cache read and write tokens); none after a compaction, until a step reports again. */
  tokens: Schema.optionalKey(Schema.Number),
})
export type Mark = typeof Mark.Type

/** The lifetime a request's cache is written for, and whether its session has outlived its agent's own. */
export interface RequestCache {
  /** Absent when the agent keeps no lifetime of its own: the cache lives the provider's. */
  readonly lifeMs?: number
  readonly outlived?: boolean
}

/**
 * The lifetime the request of a session whose agent keeps `declared` (ms)
 * writes its cache for, given the session's last cache mark.
 *
 * An agent's short lifetime (an orchestration role's 5 minutes) pays off only
 * while the session's requests follow each other closely. A session that comes
 * back after its own lifetime has passed but before the provider's has (a long
 * shell command, a wait, a resumed role) is `outlived`: its cache had expired,
 * and it would have read it at the provider's lifetime. The request that came
 * back writes its prompt again anyway, so it writes it for the provider's
 * lifetime, and every request after asks for that, for as long as each follows
 * the last within it.
 *
 * While the session's cache lives, a request asks for the lifetime it was
 * written for: the provider keeps a cache per lifetime, so a request that asks
 * for another reads none of it (the ledger, 2026-11: 13 of 13 requests that
 * raised five minutes to an hour within the five minutes wrote the whole
 * prompt again).
 *
 * A session whose prompt has grown to `grown.atTokens` earns `grown.lifeMs`
 * (lifetimes.ts `grownLifetime`): only at a write that is paid anyway, its
 * first in the pool's memory or one after its cache expired; while it lives,
 * the lifetime it was written with stands. Its size is `stored`, the prompt
 * of its newest step as the host's session store keeps it (the pool's server
 * reads it: a restart or a pruned mark loses nothing), else its newest step's
 * as this pool saw it (`Mark.tokens`, kept in memory only).
 */
export const requestCache = (rules: Rules, last: Mark | undefined, declared: number | undefined, now: number, grown: Option.Option<Grown> = Option.none(), stored: Option.Option<number> = Option.none()): RequestCache => {
  if (declared === undefined) return {}
  const size = Option.orElse(stored, () => Option.flatMap(Option.fromUndefinedOr(last), (mark) => Option.fromUndefinedOr(mark.tokens)))
  const earned = grown.pipe(Option.filter((each) => each.lifeMs > declared && Option.exists(size, (tokens) => tokens >= each.atTokens)))
  if (last === undefined) return Option.match(earned, { onNone: () => ({ lifeMs: declared }), onSome: (each) => ({ lifeMs: each.lifeMs }) })
  const gap = now - last.at
  const lastLifeMs = last.lifeMs ?? rules.cacheLifeMs
  if (gap < lastLifeMs) return { lifeMs: lastLifeMs, ...(last.outlived === true ? { outlived: true } : {}) }
  if (Option.isSome(earned)) return { lifeMs: earned.value.lifeMs }
  if (declared >= rules.cacheLifeMs || gap >= rules.cacheLifeMs) return { lifeMs: declared }
  return { lifeMs: rules.cacheLifeMs, outlived: true }
}

/**
 * The lifetime a keep-warm ping (a `generate` request) of a session asks for: the one its cached prefix was written
 * with (`last`), however long the wait before it. The ping only reads that prefix: a ping placed after its agent's
 * lifetime has passed (held by the pace, or tried again) that asked for the provider's would read none of it, and the
 * cache mod's ping guard refuses it (the daily riff, 2026-12-15: 24 refusals on one host, the caches then expired).
 * A session with no mark asks as any request does (`asked`: `requestCache`).
 */
export const pingCache = (written: Option.Option<Mark>, asked: () => RequestCache): RequestCache =>
  Option.match(written, {
    onNone: asked,
    // The mark carries the lifetime its prefix was written with, and whether that was the session's outliving one.
    onSome: (mark): RequestCache => mark,
  })

/**
 * Whether a cache mark is kept at `now`: while it lives, and at least for the
 * provider's lifetime, so a session that outlives its agent's shorter one is
 * known when it comes back (`requestCache`). A session's size is not kept
 * here past that: the host's session store keeps it (`requestCache` `stored`).
 */
export const markKept = (rules: Rules, mark: Mark, now: number): boolean =>
  now - mark.at < Math.max(mark.lifeMs ?? rules.cacheLifeMs, rules.cacheLifeMs)

/** The key of a session's newest request of a kind. */
export const placedKey = (sessionID: string, kind: RequestKind) => `${sessionID}:${kind}`

/** The same step, wherever it is held. */
export const stepIdentity = (step: Step) => `${step.at}/${step.sessionID}/${step.credentialID}/${step.cost}`

export const held = (state: AccountPoolState, credentialID: string, now: number): boolean => {
  const hold = state.holds[credentialID]
  return hold !== undefined && liveHold(hold, now)
}

/** The live hold of `model` alone on an account: a refusal of that model there, never of the account's other models. */
export const modelHold = (state: Pick<AccountPoolState, "modelHolds">, credentialID: string, model: string, now: number): Option.Option<Hold> =>
  Option.filter(Option.fromUndefinedOr(state.modelHolds[credentialID]?.[model]), (hold) => hold.until > now)

/** Whether a request of `model` is held on the account: the account's own hold, or one of that model's there. */
export const heldFor = (state: AccountPoolState, credentialID: string, now: number, model: Option.Option<string>): boolean =>
  held(state, credentialID, now) || Option.exists(model, (id) => Option.isSome(modelHold(state, credentialID, id, now)))

/** The models held on an account now, each with its hold; none when no model is. */
const liveModelHolds = (state: AccountPoolState, credentialID: string, now: number): Record<string, Hold> =>
  Object.fromEntries(Object.entries(state.modelHolds[credentialID] ?? {}).filter(([, hold]) => hold.until > now))

/** A sign-in's date is an appointment to check again, not an expiry. */
export const liveHold = (hold: Hold, now: number): boolean =>
  hold.kind === "signin" || hold.kind === "record-unreadable" || hold.until > now

/** The newest reading, with each window that has since reset read as empty. */
const freshReading = (state: AccountPoolState, credentialID: string, now: number): QuotaReading | undefined => {
  const reading = state.readings[credentialID]
  if (reading === undefined) return undefined
  return {
    ...reading,
    windows: reading.windows.map((window) =>
      window.resetAt !== undefined && window.resetAt <= now ? { ...window, utilization: 0 } : window,
    ),
  }
}

/**
 * At its share: the 5-hour window spent to the pool's share of it. The week is
 * not a share here: the even line and the week's hold line (pace.ts) bound it,
 * and placement spends the week that would expire most unused first
 * (placement.ts `expiring`), its last points too. A model's own window limits
 * only that model, and an unknown window never binds.
 */
const noRoom = (reading: QuotaReading | undefined): boolean =>
  reading !== undefined && reading.windows.some((window) => window.name === "5h" && window.utilization >= FIVE_HOUR_SHARE)

/** What was worked out from a part of the state at `from`, which stands until `until`: the first of its marks or steps to lapse. */
interface Standing<A> {
  readonly from: number
  readonly until: number
  readonly answer: A
}
/**
 * `work` of a part of the state, kept while that part is the same object and nothing in it has lapsed: every request
 * asks several times, of every session and step the pool still holds, and most asks find the part as it was.
 */
const standingOver = <K extends object, A>(work: (part: K, now: number, lapses: (at: number) => void) => A) => {
  const kept = new WeakMap<K, Standing<A>>()
  return (part: K, now: number): A => {
    const held = Option.filter(Option.fromUndefinedOr(kept.get(part)), ({ from, until }) => from <= now && now < until)
    return Option.getOrElse(held, () => {
      let until = Number.POSITIVE_INFINITY
      const answer = work(part, now, (at) => {
        until = Math.min(until, at)
      })
      const made = { from: now, until, answer }
      kept.set(part, made)
      return made
    }).answer
  }
}

interface Live {
  readonly where: ReadonlyMap<string, string>
  /** How many of them each account has. */
  readonly counts: ReadonlyMap<string, number>
}
/** By the runs, the pool's default cache life and the caches: a new object of either is worked out anew. */
const liveOver = new WeakMap<AccountPoolState["runs"], Map<number, (recent: AccountPoolState["recent"], now: number) => Live>>()
/** Each session whose run, or cache, is on an account now. */
const liveSessions = (state: AccountPoolState, now: number, rules: Rules): Live => {
  const byLife = liveOver.get(state.runs) ?? new Map<number, (recent: AccountPoolState["recent"], now: number) => Live>()
  liveOver.set(state.runs, byLife)
  const work = byLife.get(rules.cacheLifeMs) ?? standingOver((recent: AccountPoolState["recent"], now, lapses) => {
    const where = new Map<string, string>()
    for (const [sessionID, mark] of Object.entries(recent))
      if (cacheLives(rules, mark, now)) {
        where.set(sessionID, mark.credentialID)
        lapses(mark.at + (mark.lifeMs ?? rules.cacheLifeMs))
      }
    for (const [sessionID, mark] of Object.entries(state.runs))
      if (now - mark.at < PIN_IDLE_MS) {
        where.set(sessionID, mark.credentialID)
        lapses(mark.at + PIN_IDLE_MS)
      }
    const counts = new Map<string, number>()
    for (const account of where.values()) counts.set(account, (counts.get(account) ?? 0) + 1)
    return { where, counts }
  })
  byLife.set(rules.cacheLifeMs, work)
  return work(state.recent, now)
}

/** The steps of the last 5 hours: what each account, and all of them, spent, and the sessions that spent. */
const recentLoad = standingOver((steps: AccountPoolState["steps"], now, lapses) => {
  const loads = new Map<string, number>()
  const sessions = new Set<string>()
  let spent = 0
  for (const step of steps)
    if (now - step.at < WINDOW_MS) {
      lapses(step.at + WINDOW_MS)
      loads.set(step.credentialID, (loads.get(step.credentialID) ?? 0) + step.cost)
      spent += step.cost
      if (step.cost > 0) sessions.add(step.sessionID)
    }
  return { loads, spent, sessions: sessions.size }
})

const PENDING_PREFIX = "\u0000pending-launch:"

/**
 * A view of the pool's state with admitted starts that have not made their first request
 * counted as live on their reserved login (`rank`, `status`). `skipSession` leaves that
 * session's own reservation out: its placement weighs it directly, not through the session's cache mark.
 */
export const withPendingLaunches = (
  state: AccountPoolState,
  pending: ReadonlyArray<LaunchReservation>,
  now: number,
  rules: Rules,
  skipSession?: string,
): AccountPoolState => {
  if (pending.length === 0) return state
  const recent = { ...state.recent }
  const runs = { ...state.runs }
  let changed = false
  for (const launch of pending) {
    const owner = Option.fromUndefinedOr(launch.sessionID)
    if (Option.exists(owner, (id) => id === skipSession)) continue
    const key = Option.getOrElse(owner, () => `${PENDING_PREFIX}${launch.launchID}`)
    const live = Option.exists(owner, (id) => {
      const cached = Option.fromUndefinedOr(state.recent[id])
      const running = Option.fromUndefinedOr(state.runs[id])
      return Option.exists(cached, (mark) => cacheLives(rules, mark, now)) || Option.exists(running, (mark) => now - mark.at < PIN_IDLE_MS)
    })
    if (live) continue
    const mark = { credentialID: launch.credentialID, at: now }
    recent[key] = mark
    runs[key] = mark
    changed = true
  }
  return Match.value(changed).pipe(
    Match.when(true, () => ({ ...state, recent, runs })),
    Match.orElse(() => state),
  )
}

/**
 * The account `sessionID`'s prompt cache lives on now; with none, the one `cacheOf`'s lives on (a fork reads its
 * source's cache); none when neither lives.
 */
export const cachedOn = (state: AccountPoolState, sessionID: string, now: number, rules: Rules, cacheOf: Option.Option<string>): Option.Option<string> => {
  const liveCache = (owner: string) =>
    Option.fromUndefinedOr(state.recent[owner]).pipe(
      Option.filter((cache) => cacheLives(rules, cache, now)),
      Option.map((cache) => cache.credentialID),
    )
  return Option.orElse(liveCache(sessionID), () => Option.flatMap(cacheOf, liveCache))
}

/** The share of an account's most used window, as last read; none with no window read. */
const usedOf = (reading: Option.Option<Pick<QuotaReading, "windows">>): Option.Option<number> =>
  reading.pipe(
    Option.map(({ windows }) => windows.map((window) => window.utilization)),
    Option.filter((shares) => shares.length > 0),
    Option.map((shares) => Math.max(...shares)),
  )

/**
 * The accounts in placement order for a new run of `sessionID`; none when the
 * pool has no account. The account the session's cache is on comes first
 * while it lives; with none, the account `cacheOf`'s cache is on (a fork
 * reads its source's cache). With `eligible`, the request's admission, an
 * account it leaves out goes after every one it names, its cache too, unless
 * `paced` says the pace alone left it out (placement keeps the cache there
 * under the soft quota warning).
 */
export const rank = (
  state: AccountPoolState,
  sessionID: string,
  now: number,
  rules: Rules,
  cacheOf?: string,
  eligible?: ReadonlyArray<string>,
  paced: ReadonlyArray<string> = [],
): ReadonlyArray<string> => {
  const [first, ...others] = state.credentials
  if (first === undefined) return []
  const { loads, spent, sessions } = recentLoad(state.steps, now)
  const { where, counts } = liveSessions(state, now, rules)
  const slot = (credentialID: string): PlacementSlot<string> => {
    const reading = freshReading(state, credentialID, now)
    const weekly = reading?.windows.find((window) => window.name === "7d")
    return {
      slot: credentialID,
      load: loads.get(credentialID) ?? 0,
      live: (counts.get(credentialID) ?? 0) - Number(where.get(sessionID) === credentialID),
      held: held(state, credentialID, now),
      noRoom: noRoom(reading),
      ...(weekly?.resetAt === undefined ? {} : { weeklyResetAt: weekly.resetAt, weeklyUsed: weekly.utilization }),
      eligible: Option.match(Option.fromUndefinedOr(eligible), { onNone: () => true, onSome: (ids) => ids.includes(credentialID) }),
      paced: paced.includes(credentialID),
      ...Option.match(usedOf(Option.fromUndefinedOr(reading)), { onNone: () => ({}), onSome: (used) => ({ used }) }),
    }
  }
  const preferred = Option.getOrUndefined(Option.filter(cachedOn(state, sessionID, now, rules, Option.fromUndefinedOr(cacheOf)), (id) => state.credentials.includes(id)))
  return rankPlacement({
    slots: [slot(first), ...others.map(slot)],
    spent,
    sessions,
    now,
    ...(preferred === undefined ? {} : { preferred }),
  })
}

/** The account the session's newest request of `kind` went out on. */
export const placedOn = (state: AccountPoolState, sessionID: string, kind: RequestKind): string | undefined =>
  state.placed[placedKey(sessionID, kind)]

/**
 * The account a response of `kind` came back from: where the request was placed, or, for a primary request placed
 * before a restart (this copy never saw it), the account the ledger's mark says the session's last request went on.
 */
export const answeredOn = (state: AccountPoolState, sessionID: string, kind: RequestKind): Option.Option<string> =>
  Option.orElse(Option.fromNullishOr(placedOn(state, sessionID, kind)), () =>
    Option.map(
      Option.filter(Option.fromNullishOr(state.recent[sessionID]), () => kind === "primary"),
      (mark) => mark.credentialID,
    ),
  )

/** When the session last sent a request through this pool, epoch ms. */
export const lastPlacedAt = (state: AccountPoolState, sessionID: string): number | undefined =>
  state.recent[sessionID]?.at ?? state.runs[sessionID]?.at

/**
 * Whether a failed primary request of `sessionID` should go again at once:
 * its account is now held. It goes out on another account that is not, or,
 * with every account held, the pool refuses it by name (`AccountsHeld`): the
 * turn ends on the pool's words and when the first account opens, not on the
 * provider's refusal.
 */
export const shouldFailOver = (state: AccountPoolState, sessionID: string, now: number): boolean => {
  return Option.exists(answeredOn(state, sessionID, "primary"), (account) => held(state, account, now))
}

/**
 * The account a session is on, as the session method reports it (without the
 * login's label, which its store holds): where its newest primary request went
 * out, else, before it has sent one, the pool's pick for its first (`rank`).
 * The reading counts a window that has reset since as empty. None when the
 * pool has no account.
 */
export const sessionAccount = (
  state: AccountPoolState,
  sessionID: string,
  now: number,
  rules: Rules,
): Omit<SessionAccount, "pool" | "label"> | undefined => {
  const placed = placedOn(state, sessionID, "primary")
  const credentialID = placed ?? rank(state, sessionID, now, rules)[0]
  if (credentialID === undefined) return undefined
  const hold = state.holds[credentialID]
  const reading = freshReading(state, credentialID, now)
  return {
    credentialID,
    on: placed === undefined ? "next" : "placed",
    ...(hold !== undefined && liveHold(hold, now) ? { hold } : {}),
    ...(reading === undefined ? {} : { reading }),
  }
}

/** Each account as the status method reports it. */
export const status = (state: AccountPoolState, now: number, rules: Rules): ReadonlyArray<AccountStatus> => {
  const { loads } = recentLoad(state.steps, now)
  const { counts: lives } = liveSessions(state, now, rules)
  return state.credentials.map((credentialID) => {
    const hold = state.holds[credentialID]
    const reading = state.readings[credentialID]
    const modelHolds = liveModelHolds(state, credentialID, now)
    return {
      credentialID,
      ...(hold !== undefined && liveHold(hold, now) ? { hold } : {}),
      ...Option.match(Option.liftPredicate(modelHolds, (held) => Object.keys(held).length > 0), { onNone: () => ({}), onSome: (modelHolds) => ({ modelHolds }) }),
      ...(reading === undefined ? {} : { reading }),
      ...Option.match(Option.fromUndefinedOr(state.usageReadFailures[credentialID]), {
        onNone: () => ({}),
        onSome: (usageReadFailure) => ({ usageReadFailure }),
      }),
      load: loads.get(credentialID) ?? 0,
      live: lives.get(credentialID) ?? 0,
      noRoom: noRoom(freshReading(state, credentialID, now)),
    }
  })
}
