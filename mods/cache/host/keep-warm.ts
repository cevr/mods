// Keep-warm's outside systems as OpenCode offers them:
// - the schedules in the plugin's storage, under `keep-warm/<session>`
//   (shared by every location's copy; each schedule names its copy);
// - what a session waits on: `session.get` (it runs while `time.busy` is
//   later than `time.idle`, packages/schema/src/session.ts) and its children
//   (`session.list({ parentID })`, each running the same way);
// - the model's prices from the location's catalog (`model.list`, `cost`,
//   USD per million tokens by context tier), the write at the lifetime's rate
//   (price.ts `writeRate`);
// - the pool's `move` (cmd/pool): whether the session's next request leaves
//   the login its cache is on; and its `keepWarm` method, which records a
//   ping's cost on the session's login as a keep-warm request;
// - the ping: `session.generate` (packages/core/src/session/generate.ts), the
//   session's own request with one short prompt, written to no history.
import type { Plugin } from "@opencode/plugin/effect"
import { DateTime, Effect, Layer, Option, Schema } from "effect"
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

/** How many of a session's newest children are read for running work. */
const CHILDREN = 50

const usageOf = (result: { readonly tokens: { readonly cache: { readonly read: number; readonly write: number } }; readonly cost: number }): PingUsage => ({
  read: result.tokens.cache.read,
  write: result.tokens.cache.write,
  cost: Number(result.cost),
})

/** What a session waits on: its own turn, the children of it that run, or nothing. */
const waitingOf = (ctx: Plugin.Context, sessionID: string) =>
  Effect.gen(function* () {
    const id = yield* decodeSessionID(sessionID)
    const session = yield* ctx.session.get({ sessionID: id })
    if (running(session.time)) return WaitingOn.cases.Turn.make({})
    const children = yield* ctx.session.list({ parentID: id, order: "desc", limit: CHILDREN })
    const count = children.data.filter((child) => running(child.time)).length
    if (count > 0) return WaitingOn.cases.Work.make({ count })
    return WaitingOn.cases.Nothing.make({})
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

/** The host's side; `ping` and `spent` may be put in by a test (the simulated host offers no `session.generate`). */
export const hostFrom = (ctx: Plugin.Context, replace: Partial<Pick<WarmHost["Service"], "ping" | "spent">> = {}): Layer.Layer<WarmHost> =>
  Layer.succeed(
    WarmHost,
    WarmHost.of({
      waiting: (sessionID) => waitingOf(ctx, sessionID),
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
