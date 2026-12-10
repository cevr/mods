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
import type { WaitingOn } from "../keep-warm.ts"
import { rateFor, writeRate } from "../price.ts"
import { type PingUsage, WarmHost, WarmSchedule, WarmSchedules } from "../service.ts"
import { familyOf } from "../ttl.ts"

/** The prompt a ping sends after the session's context; its answer is read for its usage and dropped. */
export const PING_PROMPT = "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK"

const PREFIX = "keep-warm/"
const decodeSchedule = Schema.decodeUnknownOption(WarmSchedule)
const encodeSchedule = Schema.encodeSync(Schema.toCodecJson(WarmSchedule))

type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]
const sessionIDOf = (sessionID: string) => sessionID as SessionID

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

const millis = (time: DateTime.Utc | undefined) => (time === undefined ? undefined : DateTime.toEpochMillis(time))
const running = (time: { readonly busy?: DateTime.Utc; readonly idle?: DateTime.Utc }) => {
  const busy = millis(time.busy)
  const idle = millis(time.idle)
  return busy !== undefined && (idle === undefined || busy > idle)
}

/** How many of a session's newest children are read for running work. */
const CHILDREN = 50

const usageOf = (result: { readonly tokens: { readonly cache: { readonly read: number; readonly write: number } }; readonly cost: number }): PingUsage => ({
  read: result.tokens.cache.read,
  write: result.tokens.cache.write,
  cost: Number(result.cost),
})

/** The host's side; `ping` and `spent` may be put in by a test (the simulated host offers no `session.generate`). */
export const hostFrom = (
  ctx: Plugin.Context,
  replace: Partial<Pick<WarmHost["Service"], "ping" | "spent">> = {},
): Layer.Layer<WarmHost> =>
  Layer.succeed(
    WarmHost,
    WarmHost.of({
      waiting: (sessionID) =>
        Effect.gen(function* () {
          const session = yield* ctx.session.get({ sessionID: sessionIDOf(sessionID) })
          if (running(session.time)) return { _tag: "Turn" } as WaitingOn
          const children = yield* ctx.session.list({ parentID: sessionIDOf(sessionID), order: "desc", limit: CHILDREN })
          const count = children.data.filter((child) => running(child.time)).length
          return count > 0 ? ({ _tag: "Work", count } as WaitingOn) : ({ _tag: "Nothing" } as WaitingOn)
        }).pipe(Effect.orElseSucceed((): WaitingOn => ({ _tag: "Nothing" }))),
      parentOf: (sessionID) =>
        ctx.session.get({ sessionID: sessionIDOf(sessionID) }).pipe(
          Effect.map((session) => Option.fromNullishOr(session.parentID as string | undefined)),
          Effect.orElseSucceed(() => Option.none<string>()),
        ),
      prices: (model, ttlMs, tokens) =>
        ctx.model.list({ location: { directory: ctx.location.directory } }).pipe(
          Effect.map((models) => {
            const entry = models.data.find((item) => `${item.providerID}/${item.id}` === model)
            if (entry === undefined) return Option.none()
            const rates = entry.cost.map((cost) => ({ tier: cost.tier?.size, input: cost.input, cacheRead: cost.cache.read, cacheWrite: cost.cache.write, output: cost.output }))
            const rate = rateFor(rates, tokens)
            if (rate === undefined) return Option.none()
            const output = rates.find((each) => each.tier === rate.tier)?.output ?? 0
            return Option.some({ input: rate.input, cacheRead: rate.cacheRead, cacheWrite: writeRate(rate, familyOf(entry.providerID, entry.id), ttlMs), output })
          }),
          Effect.orElseSucceed(() => Option.none()),
        ),
      moved: (schedule) => {
        const [providerID = "", ...rest] = schedule.model.split("/")
        const question = { sessionID: schedule.sessionID, providerID, model: rest.join("/"), ...(schedule.agent === undefined ? {} : { agent: schedule.agent }) }
        return Effect.suspend(() => ctx.rpc(POOL_STATUS).move(question)).pipe(
          Effect.map((answer) => answer.moving),
          // No pool, or one that cannot answer: no move is known.
          Effect.catchCause(() => Effect.succeed(false)),
        )
      },
      ping:
        replace.ping ??
        ((sessionID) =>
          ctx.session.generate({ sessionID: sessionIDOf(sessionID), prompt: PING_PROMPT }).pipe(
            Effect.map((result) => Option.some(usageOf(result))),
            Effect.catchCause((cause) => Effect.logWarning("keep-warm: the ping failed", { sessionID, cause }).pipe(Effect.as(Option.none()))),
          )),
      spent:
        replace.spent ??
        ((sessionID, usage, login) =>
          Effect.suspend(() => ctx.rpc(POOL_STATUS).keepWarm({ sessionID, cost: usage.cost, ...(login === undefined ? {} : { login }) })).pipe(Effect.asVoid, Effect.ignoreCause)),
    }),
  )
