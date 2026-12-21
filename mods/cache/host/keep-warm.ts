// Keep-warm's outside systems as OpenCode offers them:
// - the schedules in the plugin's storage, under `keep-warm/<session>`
//   (shared by every location's copy; each schedule names its copy);
// - what a session waits on: `session.get` (it runs while `time.busy` is
//   later than `time.idle`, packages/schema/src/session.ts) and the sessions
//   below it at any depth (`session.list({ parentID })` level by level,
//   `subtreeOf`, each running the same way); and what the
//   session record does not show, heard from the host's events (`Waits`):
//   the tool calls a session runs (`session.tool.called`, the call not the
//   provider's, until `session.tool.success` or `.failed`) and the
//   background work its newest `experimental.idle` listed (held handles,
//   shells, subagents); and the Sabbath's rest (@dotfiles/decider/sabbath),
//   when nothing resumes a session until it ends;
// - the model's prices from the location's catalog (`model.list`, `cost`,
//   USD per million tokens by context tier), the write at the lifetime's rate
//   (price.ts `writeRate`);
// - the pool's `move` (cmd/pool): whether the session's next request leaves
//   the login its cache is on; and its `keepWarm` method, which records a
//   ping's cost on the session's login as a keep-warm request;
// - the ping: `session.generate` (packages/core/src/session/generate.ts), the
//   session's own request with one short prompt, written to no history.
import type { Plugin } from "@opencode/plugin/effect"
import { Clock, DateTime, Effect, Layer, Option, Schema } from "effect"
import { currentPlace, type Place, rest } from "@dotfiles/decider/sabbath"
import { POOL_STATUS } from "@dotfiles/opencode-pool/status"
import { OFFERED, SESSION_LIFETIME_KEY } from "@dotfiles/opencode-pool/lifetimes"
import { readHeldSend } from "@dotfiles/opencode-pool/refuse"
import { type Verification, WaitingOn } from "../keep-warm.ts"
import { rateFor, writeRate } from "../price.ts"
import { type PingUsage, UNIT_WAIT, UnitWait, WarmHost, WarmSchedule, WarmSchedules } from "../service.ts"
import { familyOf } from "../ttl.ts"
import { afterUse, atReconcile, atTurnEnd, LifetimeChoice } from "../waiting-lifetime.ts"

/** The prompt a ping sends after the session's context; its answer is read for its usage and dropped. */
export const PING_PROMPT = "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK"

const PREFIX = "keep-warm/"
const decodeSchedule = Schema.decodeUnknownOption(WarmSchedule)
const encodeSchedule = Schema.encodeSync(Schema.toCodecJson(WarmSchedule))

/** The host's session id, as its API takes one. */
const HostSessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const decodeSessionID = Schema.decodeUnknownEffect(HostSessionID)

export const schedulesFrom = (ctx: Pick<Plugin.Context, "storage">): Layer.Layer<WarmSchedules> =>
  Layer.succeed(
    WarmSchedules,
    WarmSchedules.of({
      get: (sessionID) => ctx.storage.get(PREFIX + sessionID).pipe(Effect.map(decodeSchedule), Effect.orElseSucceed(() => Option.none())),
      put: (schedule) => ctx.storage.set(PREFIX + schedule.sessionID, encodeSchedule(schedule)).pipe(Effect.ignoreCause),
      remove: (sessionID) => ctx.storage.remove(PREFIX + sessionID).pipe(Effect.ignoreCause),
      list: ctx.storage.scan({ prefix: PREFIX, limit: 10_000 }).pipe(
        Effect.map((page) => page.entries.flatMap((entry) => Option.toArray(decodeSchedule(entry.value)))),
        Effect.orElseSucceed((): ReadonlyArray<WarmSchedule> => []),
      ),
    }),
  )

/** A session's times as the host keeps them: its turn runs while `busy` is later than `idle`. */
interface Times {
  readonly busy?: DateTime.Utc
  readonly idle?: DateTime.Utc
}
const running = (time: Times): boolean =>
  Option.match(Option.map(Option.fromUndefinedOr(time.busy), DateTime.toEpochMillis), {
    onNone: () => false,
    onSome: (busy) => Option.match(Option.map(Option.fromUndefinedOr(time.idle), DateTime.toEpochMillis), { onNone: () => true, onSome: (idle) => busy > idle }),
  })

/** How many of a session's newest children are read for running work, at each level of its tree. */
const CHILDREN = 50
/** How many sessions below one are read in all: its subtree, breadth first. */
const SUBTREE = 200

/** A session below another, as the host lists it: its id and times. */
export interface Below {
  readonly id: string
  readonly time: Times
}

/**
 * Every session below `root`, breadth first, up to `SUBTREE`: its children, theirs, and so on at any depth (owner,
 * 2026-12-13: subagents nest as deep as the pool allows), each listed once, so a busy grandchild under an idle child
 * keeps the root's lane open as a busy child does.
 */
export const subtreeOf = <E, R>(children: (sessionID: string) => Effect.Effect<ReadonlyArray<Below>, E, R>, root: string) =>
  Effect.gen(function* () {
    const found: Array<Below> = []
    const seen = new Set([root])
    const queue = [root]
    for (const next of queue) {
      if (found.length >= SUBTREE) break
      for (const child of yield* children(next)) {
        if (seen.has(child.id)) continue
        seen.add(child.id)
        found.push(child)
        queue.push(child.id)
      }
    }
    return found.slice(0, SUBTREE)
  })

const usageOf = (result: { readonly tokens: { readonly cache: { readonly read: number; readonly write: number } }; readonly cost: number }): PingUsage => ({
  read: result.tokens.cache.read,
  write: result.tokens.cache.write,
  cost: Number(result.cost),
})

/** A session's waits its record does not show: the tool calls it runs, the background work its newest idle listed. */
export interface Waits {
  readonly tools: number
  readonly background: number
  /** A subagent whose turn ended for good (an idle holding nothing back): the detached shells it left resume neither it nor its parent. */
  readonly finished?: boolean
}

/**
 * The waits heard from the host's events. Tool calls are memory (a restart cuts them, and the host wakes their
 * owner); an idle's background and a subagent's finish are also kept durably (`waitsFrom`), for a restart does not
 * end that work and no idle is heard again until it does.
 */
export interface WaitsLog {
  /** A tool call of the session starts (`session.tool.called`); a provider's own call runs inside its request and is not one. */
  readonly called: (sessionID: string, callID: string) => void
  /** The call settled (`session.tool.success` or `.failed`). */
  readonly settled: (sessionID: string, callID: string) => void
  /** The session went idle with `background` work it owns still running (`experimental.idle`, read by `ownWork`). */
  readonly idle: (sessionID: string, background: number) => void
  /** A subagent went idle holding nothing back (`heardIdle`): it reported to its parent and its turn ended for good. */
  readonly finished: (sessionID: string) => void
  /** A turn begins: the background its last idle listed is read again at its next idle. */
  readonly began: (sessionID: string) => void
  readonly removed: (sessionID: string) => void
  readonly of: (sessionID: string) => Waits
  /** What of the session's waits outlives a restart: its idle's background and its finish; none when neither. */
  readonly kept: (sessionID: string) => Option.Option<KeptWaits>
  /** Tells the waits a request or ping used the session's cache for `ttlMs` at `at` (a chosen hour runs to its expiry). */
  readonly used?: (sessionID: string, at: number, ttlMs: number) => Effect.Effect<void>
}

/** What `WaitsLog.kept` keeps of a session. */
export const KeptWaits = Schema.Struct({
  background: Schema.Number,
  finished: Schema.Boolean,
  /** Until when the session's chosen hour is held (epoch ms), for a waiting implementor; absent for any other. */
  lifetimeUntil: Schema.optionalKey(Schema.Number),
})
export type KeptWaits = typeof KeptWaits.Type

export const makeWaits = (restored: ReadonlyArray<readonly [string, KeptWaits]> = []): WaitsLog => {
  const calls = new Map<string, ReadonlySet<string>>()
  const background = new Map(restored.flatMap(([sessionID, kept]) => Option.toArray(Option.liftPredicate([sessionID, kept.background] as const, () => kept.background > 0))))
  const done = new Set(restored.flatMap(([sessionID, kept]) => Option.toArray(Option.liftPredicate(sessionID, () => kept.finished))))
  const callsOf = (sessionID: string) => calls.get(sessionID) ?? new Set<string>()
  return {
    called: (sessionID, callID) => void calls.set(sessionID, new Set([...callsOf(sessionID), callID])),
    settled: (sessionID, callID) => {
      const left = [...callsOf(sessionID)].filter((each) => each !== callID)
      if (left.length === 0) calls.delete(sessionID)
      else calls.set(sessionID, new Set(left))
    },
    idle: (sessionID, count) => void background.set(sessionID, count),
    finished: (sessionID) => {
      background.delete(sessionID)
      done.add(sessionID)
    },
    began: (sessionID) => {
      background.delete(sessionID)
      done.delete(sessionID)
    },
    removed: (sessionID) => {
      calls.delete(sessionID)
      background.delete(sessionID)
      done.delete(sessionID)
    },
    of: (sessionID) => ({ tools: callsOf(sessionID).size, background: background.get(sessionID) ?? 0, finished: done.has(sessionID) }),
    kept: (sessionID) =>
      Option.liftPredicate({ background: background.get(sessionID) ?? 0, finished: done.has(sessionID) }, (kept) => kept.background > 0 || kept.finished),
  }
}

const WAITS = "keep-warm-waits/"
const decodeKept = Schema.decodeUnknownOption(KeptWaits)
const encodeKept = Schema.encodeSync(Schema.toCodecJson(KeptWaits))

/**
 * A background job as the host lists it when it starts, moves to the background or ends (`experimental.job.updated`,
 * packages/schema/src/job.ts): `sessionID` is the session that owns it (a subagent job's is its parent's).
 */
export interface JobUpdate {
  readonly id: string
  readonly sessionID: string
  readonly kind: string
  readonly status: string
  /** A shell started to outlive the task (the fork's persistent marker): it holds no report back, so no wait. */
  readonly persistent: boolean
}

/** A waits log kept in the plugin's storage too: `save` writes what it keeps of a session after a change. */
export interface DurableWaits extends WaitsLog {
  readonly save: (sessionID: string) => Effect.Effect<void>
  /** A job started or ended: the work each session owns that runs now, heard as it changes, not only at an idle. */
  readonly job: (update: JobUpdate) => void
  /**
   * A step of the session is about to send its request (`experimental.step`, before the pool reads the lifetime): a
   * waiting implementor with work of its own running chooses the hour now, so the request its turn ends on writes the
   * cache the wait after it reads. The hour chosen only at the turn's end reached the request after the wait, when the
   * five-minute cache the turn's last request wrote had expired.
   */
  readonly stepping: (sessionID: string) => Effect.Effect<void>
  /** A primary request or a keep-warm ping used the session's cache for `ttlMs` at `at`: a chosen hour runs to its expiry. */
  readonly used: (sessionID: string, at: number, ttlMs: number) => Effect.Effect<void>
}

/** Whether the session is a subagent implementor whose provider offers the hour. */
const waitingImplementor = (session: {
  readonly parentID?: string
  readonly agent?: string
  readonly model?: { readonly providerID: string }
}): boolean => {
  if (Option.isNone(Option.fromUndefinedOr(session.parentID))) return false
  if (session.agent !== "implementor") return false
  return Option.match(Option.fromUndefinedOr(session.model), {
    onNone: () => false,
    onSome: (model) =>
      Option.match(Option.fromUndefinedOr(OFFERED[model.providerID]), {
        onNone: () => false,
        onSome: (offered) => offered.includes("1h"),
      }),
  })
}

/**
 * The waits log the plugin keeps, under `keep-warm-waits/<session>`, restored as it starts: a restart inside a
 * waiting session's lifetime neither forgets the shell it waits on nor forgets that a subagent is done. It also
 * keeps a waiting implementor's chosen hour in its session metadata (`cacheTTL`): chosen at a turn's end with
 * background work pending, held until the cache it was written for has expired, then cleared.
 */
export const waitsFrom = (ctx: Pick<Plugin.Context, "storage" | "session">): Effect.Effect<DurableWaits> =>
  Effect.gen(function* () {
    const page = yield* ctx.storage.scan({ prefix: WAITS, limit: 10_000 }).pipe(Effect.orElseSucceed(() => ({ entries: [] })))
    const restored = page.entries.flatMap((entry) => Option.toArray(Option.map(decodeKept(entry.value), (kept) => [entry.key.slice(WAITS.length), kept] as const)))
    const log = makeWaits(restored)
    const saved = new Map(restored)
    const lifetime = new Map<string, number>()
    /** The jobs each session owns that run now, by id (`job`). */
    const running = new Map<string, ReadonlySet<string>>()
    for (const [sessionID, kept] of restored) {
      const until = Option.fromUndefinedOr(kept.lifetimeUntil)
      if (Option.isSome(until)) lifetime.set(sessionID, until.value)
    }

    const keptOf = (sessionID: string): Option.Option<KeptWaits> => {
      const base = log.kept(sessionID)
      const until = Option.fromUndefinedOr(lifetime.get(sessionID))
      if (Option.isNone(base) && Option.isNone(until)) return Option.none()
      const waits = Option.getOrElse(base, () => ({ background: 0, finished: false }))
      return Option.some(
        Option.match(until, {
          onNone: () => waits,
          onSome: (value) => ({ ...waits, lifetimeUntil: value }),
        }),
      )
    }

    const persist = (sessionID: string, kept: Option.Option<KeptWaits>) =>
      Option.match(kept, {
        onNone: () => Effect.sync(() => void saved.delete(sessionID)).pipe(Effect.andThen(ctx.storage.remove(WAITS + sessionID))),
        onSome: (each) => Effect.sync(() => void saved.set(sessionID, each)).pipe(Effect.andThen(ctx.storage.set(WAITS + sessionID, encodeKept(each)))),
      }).pipe(Effect.ignoreCause)

    const persistIfChanged = (sessionID: string) => {
      const kept = keptOf(sessionID)
      const before = Option.fromUndefinedOr(saved.get(sessionID))
      if (Option.makeEquivalence(sameKept)(kept, before)) return Effect.void
      return persist(sessionID, kept)
    }

    const writeHour = (sessionID: string, metadata: Readonly<Record<string, Schema.Json>>, held: Option.Option<number>) =>
      decodeSessionID(sessionID).pipe(
        Effect.flatMap((id) => {
          const existing = Option.fromUndefinedOr(metadata[SESSION_LIFETIME_KEY])
          if (Option.exists(existing, (value) => value === "1h")) return Effect.void
          if (Option.isNone(held) && Option.isSome(existing)) return Effect.void
          return ctx.session.update({ sessionID: id, metadata: { ...metadata, [SESSION_LIFETIME_KEY]: "1h" } })
        }),
        Effect.ignoreCause,
      )

    const clearHour = (sessionID: string, metadata: Readonly<Record<string, Schema.Json>>) =>
      decodeSessionID(sessionID).pipe(
        Effect.flatMap((id) => {
          const existing = Option.fromUndefinedOr(metadata[SESSION_LIFETIME_KEY])
          if (!Option.exists(existing, (value) => value === "1h")) return Effect.void
          const rest = Object.fromEntries(Object.entries(metadata).filter(([key]) => key !== SESSION_LIFETIME_KEY))
          return ctx.session.update({ sessionID: id, metadata: rest })
        }),
        Effect.ignoreCause,
      )

    /** Chooses the hour for a waiting implementor whose own work runs, unless it chose a lifetime of its own. */
    const choosePending = (sessionID: string) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const info = yield* decodeSessionID(sessionID).pipe(Effect.flatMap((id) => ctx.session.get({ sessionID: id })))
        if (!waitingImplementor(info)) return
        const metadata = Option.getOrElse(Option.fromUndefinedOr(info.metadata), (): Record<string, Schema.Json> => ({}))
        const held = Option.fromUndefinedOr(lifetime.get(sessionID))
        if (Option.isNone(held) && Option.isSome(Option.fromUndefinedOr(metadata[SESSION_LIFETIME_KEY]))) return
        const choice = atTurnEnd({ now, eligible: true, pending: true, until: held })
        if (choice._tag !== "Set") return
        lifetime.set(sessionID, choice.until)
        yield* writeHour(sessionID, metadata, held)
        yield* persistIfChanged(sessionID)
      }).pipe(Effect.ignoreCause)

    return {
      ...log,
      removed: (sessionID) => {
        running.delete(sessionID)
        log.removed(sessionID)
      },
      job: (update) => {
        const ids = new Set(running.get(update.sessionID) ?? [])
        if (update.status === "running" && !(update.kind === "shell" && update.persistent === true)) ids.add(update.id)
        else ids.delete(update.id)
        if (ids.size === 0) running.delete(update.sessionID)
        else running.set(update.sessionID, ids)
      },
      // `running` keeps only sessions with a job running.
      stepping: (sessionID) =>
        Effect.suspend(() => Option.match(Option.fromUndefinedOr(running.get(sessionID)), { onNone: () => Effect.void, onSome: () => choosePending(sessionID) })),
      save: (sessionID) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const session = yield* decodeSessionID(sessionID).pipe(
            Effect.flatMap((id) => ctx.session.get({ sessionID: id })),
            Effect.map((info) => Option.some(info)),
            Effect.orElseSucceed(() => Option.none()),
          )
          yield* Option.match(session, {
            onNone: () => {
              lifetime.delete(sessionID)
              return Effect.void
            },
            onSome: (info) => {
              const metadata = Option.getOrElse(Option.fromUndefinedOr(info.metadata), (): Record<string, Schema.Json> => ({}))
              const held = Option.fromUndefinedOr(lifetime.get(sessionID))
              const waits = log.of(sessionID)
              const pending = waits.background > 0 && waits.finished !== true
              const idle = pending || waits.finished === true
              const eligible = waitingImplementor(info)
              const explicit = Option.isSome(Option.fromUndefinedOr(metadata[SESSION_LIFETIME_KEY]))
              let choice: LifetimeChoice = LifetimeChoice.cases.Unchanged.make({})
              if (Option.isSome(held) && !eligible) choice = atReconcile({ now, until: held })
              else if (eligible && idle && pending && Option.isNone(held) && explicit) choice = LifetimeChoice.cases.Unchanged.make({})
              else if (eligible && idle) choice = atTurnEnd({ now, eligible, pending, until: held })
              else if (eligible) choice = atReconcile({ now, until: held })
              if (choice._tag === "Set") {
                lifetime.set(sessionID, choice.until)
                return writeHour(sessionID, metadata, held)
              }
              if (choice._tag === "Clear") {
                lifetime.delete(sessionID)
                return clearHour(sessionID, metadata)
              }
              return Effect.void
            },
          })
          yield* persistIfChanged(sessionID)
        }).pipe(Effect.ignoreCause),
      used: (sessionID, at, ttlMs) =>
        Effect.suspend(() => {
          const held = Option.fromUndefinedOr(lifetime.get(sessionID))
          return Option.match(held, {
            onNone: () => Effect.void,
            onSome: (until) => {
              const next = afterUse({ until: Option.some(until), at, ttlMs })
              return Option.match(next, {
                onNone: () => Effect.void,
                onSome: (value) => {
                  if (value === until) return Effect.void
                  lifetime.set(sessionID, value)
                  return persistIfChanged(sessionID)
                },
              })
            },
          })
        }),
    }
  })

const sameKept = (left: KeptWaits, right: KeptWaits) =>
  left.background === right.background && left.finished === right.finished && left.lifetimeUntil === right.lifetimeUntil

/**
 * How much of an idle's background the session owns. A descendant's item (a shell a subagent left) is listed for
 * information only: it wakes that descendant, never this session, and a running descendant counts as a child.
 */
export const ownWork = (sessionID: string, background: ReadonlyArray<{ readonly sessionID: string }>): number =>
  background.filter((item) => String(item.sessionID) === sessionID).length

/**
 * An item an idle lists (packages/plugin `SessionIdleBackground`), as the host hands it: a shell's job record also
 * says whether it was started `detached` (packages/core job/recovery.ts `Shell`).
 */
export interface IdleItem {
  readonly sessionID: string
  readonly kind?: string
  readonly detached?: boolean
}

/**
 * How much of an idle's background holds a subagent's report back: every item it owns but a shell started detached
 * (the fork's subagent-report `prepare`: such a shell neither holds the report nor ends with it).
 */
export const heldWork = (sessionID: string, background: ReadonlyArray<IdleItem>): number =>
  background.filter((item) => String(item.sessionID) === sessionID && !(item.kind === "shell" && item.detached === true)).length

/**
 * What an idle tells the waits. A root waits on the work it owns. A subagent holding work back is not done: the fork
 * withholds its report and that work's end wakes it, so it waits on it as a root does. One holding nothing reports
 * to its parent and its turn has ended for good, whatever detached shell it left (`finished`).
 */
export const heardIdle = (waits: WaitsLog, sessionID: string, subagent: boolean, background: ReadonlyArray<IdleItem>): void => {
  if (!subagent) return waits.idle(sessionID, ownWork(sessionID, background))
  const held = heldWork(sessionID, background)
  if (held === 0) return waits.finished(sessionID)
  return waits.idle(sessionID, held)
}

/** Whether `t` falls in the Sabbath's rest at the place, and the current or next rest's span. */
export const restOf = (t: number, place: Place = currentPlace()) => rest(t, place)

/** What waitingOf reads of a session at a decision. */
export interface WaitFacts {
  /** Its turn runs (`time.busy` later than `time.idle`). */
  readonly running: boolean
  readonly waits: Waits
  /** The sessions below it, at any depth (`subtreeOf`; an orchestrate lane is one): each running, or waiting on its own work. */
  readonly children: ReadonlyArray<{ readonly running: boolean; readonly waits: Waits }>
  /** The Sabbath's rest: no agent works, so nothing resumes the session before it ends. */
  readonly resting: boolean
}

const busy = (child: WaitFacts["children"][number]): boolean =>
  child.running || child.waits.tools > 0 || (child.waits.finished !== true && child.waits.background > 0)

/**
 * What a session waits on. A tool call it runs is work even inside its turn: the step's request has gone and no
 * request renews the cache until the call settles (a long shell, a blocking question, a subagent). Else its turn, or
 * the background its idle listed and its children still busy (a lane open), or nothing; during the rest, nothing.
 */
export const waitingFrom = (facts: WaitFacts): WaitingOn => {
  if (facts.resting) return WaitingOn.cases.Nothing.make({})
  if (facts.waits.tools > 0) return WaitingOn.cases.Work.make({ count: facts.waits.tools })
  if (facts.running) return WaitingOn.cases.Turn.make({})
  // A finished subagent waits on nothing: its parent has its report, and what it left running is not its turn's.
  if (facts.waits.finished === true) return WaitingOn.cases.Nothing.make({})
  const count = facts.waits.background + facts.children.filter(busy).length
  if (count > 0) return WaitingOn.cases.Work.make({ count })
  return WaitingOn.cases.Nothing.make({})
}

/** What a session waits on now, from its record, its children's and the waits heard. */
const waitingOf = (ctx: Plugin.Context, waits: WaitsLog, place: Place, sessionID: string) =>
  Effect.gen(function* () {
    const id = yield* decodeSessionID(sessionID)
    const now = yield* Clock.currentTimeMillis
    const session = yield* ctx.session.get({ sessionID: id })
    const below = yield* subtreeOf(
      (parent) =>
        decodeSessionID(parent).pipe(
          Effect.flatMap((parentID) => ctx.session.list({ parentID, order: "desc", limit: CHILDREN })),
          Effect.map((page) => page.data.map((child): Below => ({ id: String(child.id), time: child.time }))),
        ),
      sessionID,
    )
    return waitingFrom({
      running: running(session.time),
      waits: waits.of(sessionID),
      children: below.map((child) => ({ running: running(child.time), waits: waits.of(child.id) })),
      resting: rest(now, place).on,
    })
  }).pipe(Effect.orElseSucceed(() => WaitingOn.cases.Nothing.make({})))

/** The model's prices from the location's catalog, the write at the lifetime's rate. */
const pricesOf = (ctx: Plugin.Context, model: string, ttlMs: number, tokens: number) =>
  ctx.model.list({ location: { directory: ctx.location.directory } }).pipe(
    Effect.map((models) =>
      Option.gen(function* () {
        const entry = yield* Option.fromUndefinedOr(models.data.find((item) => `${item.providerID}/${item.id}` === model))
        const rates = entry.cost.map((cost) => ({ tier: cost.tier?.size, input: cost.input, cacheRead: cost.cache.read, cacheWrite: cost.cache.write, output: cost.output }))
        const rate = yield* Option.fromUndefinedOr(rateFor(rates, tokens))
        const output = Option.getOrElse(Option.map(Option.fromUndefinedOr(rates.find((each) => each.tier === rate.tier)), (each) => each.output), () => 0)
        return { input: rate.input, cacheRead: rate.cacheRead, cacheWrite: writeRate(rate, familyOf(entry.providerID, entry.id), ttlMs), output }
      }),
    ),
    Effect.orElseSucceed(() => Option.none()),
  )

/** The pool's answer whether the session's next request leaves the login its cache is on. */
const movedOf = (ctx: Plugin.Context, schedule: WarmSchedule) => {
  const [providerID = "", ...rest] = schedule.model.split("/")
  const question = { sessionID: schedule.sessionID, providerID, model: rest.join("/"), ...Option.match(schedule.agent, { onNone: () => ({}), onSome: (agent) => ({ agent }) }) }
  return Effect.suspend(() => ctx.rpc(POOL_STATUS).move(question)).pipe(
    Effect.map((answer) => answer.moving),
    // No pool, or one that cannot answer: no move is known.
    Effect.catchCause(() => Effect.succeed(false)),
  )
}

/** The implementor hand-back whose unit is in verify, from the orchestrate plugin's ledger answer; none when unreadable. */
const verifyingOf = (ctx: Plugin.Context, sessionID: string) =>
  Effect.suspend(() => ctx.rpc(UNIT_WAIT).unit({ sessionID })).pipe(
    Effect.map((answer) =>
      Option.match(Schema.decodeUnknownOption(UnitWait)(answer), {
        onNone: () => Option.none<Verification>(),
        onSome: (wait) => Option.liftPredicate({ round: wait.round }, () => wait.verifying && wait.round > 0),
      }),
    ),
    // No orchestrate plugin, or a ledger that cannot answer: the unit state is unknown, never waiting.
    Effect.catchCause(() => Effect.succeed(Option.none<Verification>())),
  )

/** Whether the pool's existing admission rules hold the session's next send; a held ping is dropped, not queued. */
const heldOf = (ctx: Plugin.Context, sessionID: string) =>
  Effect.suspend(() => ctx.rpc(POOL_STATUS).heldSend({ sessionID })).pipe(
    Effect.map((answer) => Option.match(readHeldSend(answer), { onNone: () => false, onSome: (held) => held.state === "held" })),
    Effect.catchCause(() => Effect.succeed(false)),
  )

/** The ping as the host sends it: the session's own request with one short prompt (`session.generate`), its usage read. */
export const generatePing = (ctx: Plugin.Context) => (sessionID: string): Effect.Effect<Option.Option<PingUsage>> =>
  decodeSessionID(sessionID).pipe(
    Effect.flatMap((id) => ctx.session.generate({ sessionID: id, prompt: PING_PROMPT })),
    Effect.map((result) => Option.some(usageOf(result))),
    Effect.catchCause((cause) => Effect.logWarning("keep-warm: the ping failed", { sessionID, cause }).pipe(Effect.as(Option.none()))),
  )

/**
 * The host's side; `ping` and `spent` may be put in by a test (the simulated host offers no `session.generate`).
 * `waits` is what the plugin heard of the sessions' tool calls and idles; `place` keeps the Sabbath's hours.
 */
export const hostFrom = (
  ctx: Plugin.Context,
  replace: Partial<Pick<WarmHost["Service"], "ping" | "spent">> = {},
  waits: WaitsLog = makeWaits(),
  place: Place = currentPlace(),
): Layer.Layer<WarmHost> =>
  Layer.succeed(
    WarmHost,
    WarmHost.of({
      waiting: (sessionID) => waitingOf(ctx, waits, place, sessionID),
      parentOf: (sessionID) =>
        decodeSessionID(sessionID).pipe(
          Effect.flatMap((id) => ctx.session.get({ sessionID: id })),
          Effect.map((session) => Option.map(Option.fromUndefinedOr(session.parentID), String)),
          Effect.orElseSucceed(() => Option.none<string>()),
        ),
      prices: (model, ttlMs, tokens) => pricesOf(ctx, model, ttlMs, tokens),
      moved: (schedule) => movedOf(ctx, schedule),
      verifying: (sessionID) => verifyingOf(ctx, sessionID),
      held: (sessionID) => heldOf(ctx, sessionID),
      ping: Option.getOrElse(Option.fromUndefinedOr(replace.ping), () => generatePing(ctx)),
      spent: Option.getOrElse(Option.fromUndefinedOr(replace.spent), () => (sessionID: string, usage: PingUsage, login: Option.Option<string>) =>
        Effect.suspend(() => ctx.rpc(POOL_STATUS).keepWarm({ sessionID, cost: usage.cost, ...Option.match(login, { onNone: () => ({}), onSome: (each) => ({ login: each }) }) })).pipe(
          Effect.asVoid,
          Effect.ignoreCause,
        )),
      cacheUsed: (sessionID, at, ttlMs) =>
        Option.match(Option.fromUndefinedOr(waits.used), {
          onNone: () => Effect.void,
          onSome: (used) => used(sessionID, at, ttlMs),
        }),
    }),
  )
