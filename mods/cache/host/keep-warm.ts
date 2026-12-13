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
import { KNOWLTON, type Place, rest } from "@dotfiles/decider/sabbath"
import { POOL_STATUS } from "@dotfiles/opencode-pool/status"
import { WaitingOn } from "../keep-warm.ts"
import { rateFor, writeRate } from "../price.ts"
import { type PingUsage, WarmHost, WarmSchedule, WarmSchedules } from "../service.ts"
import { familyOf } from "../ttl.ts"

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
  /** A subagent whose turn ended for good (its idle): the shells it left resume neither it nor its parent. */
  readonly finished?: boolean
}

/** The waits heard from the host's events, kept in memory (a restart forgets them: the record alone answers then). */
export interface WaitsLog {
  /** A tool call of the session starts (`session.tool.called`); a provider's own call runs inside its request and is not one. */
  readonly called: (sessionID: string, callID: string) => void
  /** The call settled (`session.tool.success` or `.failed`). */
  readonly settled: (sessionID: string, callID: string) => void
  /** The session went idle with `background` work it owns still running (`experimental.idle`, read by `ownWork`). */
  readonly idle: (sessionID: string, background: number) => void
  /** A subagent went idle: it reported to its parent and its turn ended for good, whatever it left running. */
  readonly finished: (sessionID: string) => void
  /** A turn begins: the background its last idle listed is read again at its next idle. */
  readonly began: (sessionID: string) => void
  readonly removed: (sessionID: string) => void
  readonly of: (sessionID: string) => Waits
}

export const makeWaits = (): WaitsLog => {
  const calls = new Map<string, ReadonlySet<string>>()
  const background = new Map<string, number>()
  const done = new Set<string>()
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
  }
}

/**
 * How much of an idle's background the session owns. A descendant's item (a shell a subagent left) is listed for
 * information only: it wakes that descendant, never this session, and a running descendant counts as a child.
 */
export const ownWork = (sessionID: string, background: ReadonlyArray<{ readonly sessionID: string }>): number =>
  background.filter((item) => String(item.sessionID) === sessionID).length

/** Whether `t` falls in the Sabbath's rest at the place, and the current or next rest's span. */
export const restOf = (t: number, place: Place = KNOWLTON) => rest(t, place)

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

/**
 * The host's side; `ping` and `spent` may be put in by a test (the simulated host offers no `session.generate`).
 * `waits` is what the plugin heard of the sessions' tool calls and idles; `place` keeps the Sabbath's hours.
 */
export const hostFrom = (
  ctx: Plugin.Context,
  replace: Partial<Pick<WarmHost["Service"], "ping" | "spent">> = {},
  waits: WaitsLog = makeWaits(),
  place: Place = KNOWLTON,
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
      ping: Option.getOrElse(Option.fromUndefinedOr(replace.ping), () => (sessionID: string) =>
        decodeSessionID(sessionID).pipe(
          Effect.flatMap((id) => ctx.session.generate({ sessionID: id, prompt: PING_PROMPT })),
          Effect.map((result) => Option.some(usageOf(result))),
          Effect.catchCause((cause) => Effect.logWarning("keep-warm: the ping failed", { sessionID, cause }).pipe(Effect.as(Option.none()))),
        )),
      spent: Option.getOrElse(Option.fromUndefinedOr(replace.spent), () => (sessionID: string, usage: PingUsage, login: Option.Option<string>) =>
        Effect.suspend(() => ctx.rpc(POOL_STATUS).keepWarm({ sessionID, cost: usage.cost, ...Option.match(login, { onNone: () => ({}), onSome: (each) => ({ login: each }) }) })).pipe(
          Effect.asVoid,
          Effect.ignoreCause,
        )),
    }),
  )
