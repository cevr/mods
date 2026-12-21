// The cache plugin's keep-warm (mods/cache/keep-warm.ts decides, keep-warm-model.ts runs it) wired to the host: a
// session whose Anthropic cache is about to lapse while it waits on a running subagent gets one ping
// (`session.generate`: its own context and a short prompt, no history), only while the pings until its resume cost
// less than one rewrite.
//
// - `model.request` marks the ping for the auth plugin (`x-opencode-keep-warm`: the smallest output, stripped there)
//   and keeps the lifetime the pool named for it and for each primary request.
// - `http.request` keeps what each primary request reads (its footprint, read off the request's path, never
//   blocking it; a digest of it in the plugin's storage, for the ping after a restart) and refuses a ping that would
//   not read it: another model, another lifetime, a changed prefix (mods/cache/ping-guard.ts).
// - Turns beginning and ending, each tool call starting, each step's cached prefix and a deleted or archived session (a
//   closed lane's) reach the
//   runner; at the start it arms every schedule kept across the stop. The tool calls running and the background each
//   idle lists are kept for the host's answer what a session waits on, each heard before the runner reads it; the
//   background and a subagent's finish are stored too (`waitsFrom`), so a restart forgets neither.
// - Each job's start and end (`experimental.job.updated`) keeps the work a session owns that runs now; each step
//   (`experimental.step`, before the pool reads the lifetime) gives a waiting implementor with such work the hour, so
//   the request its turn ends on writes the cache the wait reads. Each idle tells `turnEnded` whether work was pending
//   (the ledger's `pendingAtTurnEnd`).
import type { Plugin } from "@opencode/plugin/effect"
import { Clock, Context, Deferred, Effect, Exit, Layer, Option, Schema, Stream } from "effect"
import { segments } from "@dotfiles/opencode-cache/fingerprint"
import { generatePing, hostFrom, heardIdle, restOf, schedulesFrom, waitsFrom } from "@dotfiles/opencode-cache/host/keep-warm"
import * as KeepWarmModel from "@dotfiles/opencode-cache/keep-warm-model"
import { type Footprint, KeptFootprint, keptMismatch, keptOf, markerLifetimes, pingMismatch } from "@dotfiles/opencode-cache/ping-guard"
import type { WarmHost } from "@dotfiles/opencode-cache/service"

/** The header marking the keep-warm ping for the auth plugin, which asks for the smallest output and strips it. */
export const KEEP_WARM_HEADER = "x-opencode-keep-warm"

/** The ping and its report to the pool, when a test puts its own in (the simulated host offers no `session.generate`). */
export type Pinging = (ctx: Plugin.Context) => Partial<Pick<WarmHost["Service"], "ping" | "spent">>

const WARM_EVENTS = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.ended",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.deleted",
  "session.archived",
  "experimental.job.updated",
] as const

const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** Where a session's footprint is kept for a restart: the ping after one is held to the prefix the request before it read. */
const FOOTPRINT = "keep-warm-footprint/"
const decodeKept = Schema.decodeUnknownOption(KeptFootprint)
const encodeKept = Schema.encodeSync(Schema.toCodecJson(KeptFootprint))

/** A request's body text, from a copy; none when it has none or was read already. */
const textOf = (request: Request) => Effect.tryPromise(() => request.clone().text()).pipe(Effect.option)

/** What a request whose body text is `text` reads from the cache. */
const footprintOf = (text: string, model: string, named: Option.Option<string>): Footprint => ({
  segments: segments(Option.getOrUndefined(decodeBody(text))),
  lifetimes: markerLifetimes(text),
  model,
  named,
})

/** The lifetime the pool named in a request's headers (`ttlHeader`), trimmed; none when it named none. */
const namedIn = (headers: Readonly<Record<string, string>>, ttlHeader: string): Option.Option<string> =>
  Option.filter(
    Option.map(Option.fromUndefinedOr(headers[ttlHeader]), (value) => value.trim()),
    (value) => value !== "",
  )

/**
 * Keep-warm for this plugin copy, its hooks registered: the copy keeps warm the sessions whose requests its own hooks
 * saw (every copy hears every session's events). `ttlHeader` is the pool's lifetime header. `pinged` hears each ping
 * that read the session's cache (the ledger's judge renews the cache's lifetime from it). `turnEnded` hears each idle
 * and whether the session's own work was still pending at it.
 */
export const keepWarmOf = (
  ctx: Plugin.Context,
  pinging: Pinging,
  ttlHeader: string,
  pinged: (sessionID: string) => Effect.Effect<void> = () => Effect.void,
  turnEnded: (sessionID: string, pending: boolean) => Effect.Effect<void> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const here = `${Option.getOrElse(Option.fromUndefinedOr(ctx.location.workspaceID), () => "")}:${ctx.location.directory}`
    const waits = yield* waitsFrom(ctx)
    // A ping is one request. The host tries a failed request again (ModelRetry: ten more within about a minute and a
    // half), so a ping the guard refused or the provider did not answer (a 429) would go again and again inside its
    // window; its failure ends it instead (`stops`): the ping answers none and the window lapses, and no attempt after
    // the first leaves (`tried`).
    const stops = new Map<string, Deferred.Deferred<void>>()
    const tried = new Set<string>()
    const stop = (sessionID: string) =>
      Option.match(Option.fromUndefinedOr(stops.get(sessionID)), { onNone: () => Effect.void, onSome: (ends) => Deferred.done(ends, Exit.void).pipe(Effect.asVoid) })
    const given = pinging(ctx)
    const send = Option.getOrElse(Option.fromUndefinedOr(given.ping), () => generatePing(ctx))
    const once = (sessionID: string) =>
      Effect.gen(function* () {
        const ends = yield* Deferred.make<void>()
        stops.set(sessionID, ends)
        const usage = yield* Effect.raceFirst(send(sessionID), Deferred.await(ends).pipe(Effect.as(Option.none())))
        if (Option.exists(usage, (each) => each.read > 0)) yield* pinged(sessionID)
        return usage
      }).pipe(Effect.ensuring(Effect.sync(() => {
        stops.delete(sessionID)
        tried.delete(sessionID)
      })))
    const warm = yield* Layer.build(KeepWarmModel.layer(here).pipe(Layer.provide(Layer.merge(schedulesFrom(ctx), hostFrom(ctx, { ...given, ping: once }, waits)))))
    const keepWarm = Context.get(warm, KeepWarmModel.KeepWarm)
    const scope = yield* Effect.scope
    // What the session's newest primary request reads; the pool's lifetime for it, and for a ping under way.
    const footprints = new Map<string, Footprint>()
    const named = new Map<string, Option.Option<string>>()
    const pingKey = (sessionID: string) => `ping:${sessionID}`
    const namedFor = (key: string) => Option.flatten(Option.fromUndefinedOr(named.get(key)))

    yield* ctx.session.hook("model.request", (event) =>
      Effect.sync(() => {
        if (event.kind === "generate" && keepWarm.pinging(event.sessionID)) {
          event.headers[KEEP_WARM_HEADER] = "1"
          named.set(pingKey(event.sessionID), namedIn(event.headers, ttlHeader))
          return
        }
        if (event.kind === "primary") named.set(event.sessionID, namedIn(event.headers, ttlHeader))
      }),
    )

    yield* ctx.session.hook("http.request", (event) => {
      const model = `${event.model.providerID}/${event.model.id}`
      if (event.kind === "primary") {
        const pool = namedFor(event.sessionID)
        return textOf(event.request).pipe(
          Effect.tap(Option.match({
            onNone: () => Effect.void,
            onSome: (text) =>
              Effect.suspend(() => {
                const footprint = footprintOf(text, model, pool)
                footprints.set(event.sessionID, footprint)
                return ctx.storage.set(FOOTPRINT + event.sessionID, encodeKept(keptOf(footprint))).pipe(Effect.ignoreCause)
              }),
          })),
          Effect.forkIn(scope),
          Effect.asVoid,
        )
      }
      if (event.kind !== "generate" || !keepWarm.pinging(event.sessionID)) return Effect.void
      return Effect.gen(function* () {
        if (tried.has(event.sessionID)) {
          event.refuse = { reason: "keep-warm ping refused: a ping is tried once", until: yield* Clock.currentTimeMillis }
          return yield* stop(event.sessionID)
        }
        tried.add(event.sessionID)
        const text = Option.getOrElse(yield* textOf(event.request), () => "")
        const ping = footprintOf(text, model, namedFor(pingKey(event.sessionID)))
        const seen = Option.fromUndefinedOr(footprints.get(event.sessionID))
        // After a restart only what the store kept of the session's request is known.
        const why = yield* Option.match(seen, {
          onSome: () => Effect.succeed(pingMismatch(seen, ping)),
          onNone: () =>
            ctx.storage.get(FOOTPRINT + event.sessionID).pipe(
              Effect.map(decodeKept),
              Effect.orElseSucceed(() => Option.none()),
              Effect.map((kept) => keptMismatch(kept, ping)),
            ),
        })
        if (Option.isNone(why)) return
        const now = yield* Clock.currentTimeMillis
        yield* Effect.logWarning("keep-warm: the ping would write a new cache, not read it; refused", { sessionID: event.sessionID, why: why.value })
        event.refuse = { reason: `keep-warm ping refused: ${why.value}`, until: now }
        yield* stop(event.sessionID)
      })
    })

    // A ping the provider did not answer with its cache read (a 429, an outage) ends there.
    yield* ctx.session.hook("http.response", (event) => {
      if (event.kind !== "generate" || !keepWarm.pinging(event.sessionID)) return Effect.void
      return Option.match(Option.filter(Option.fromUndefinedOr(event.response), (response) => !response.ok), {
        onNone: () => Effect.void,
        onSome: (response) =>
          Effect.logWarning("keep-warm: the provider refused the ping; it ends", { sessionID: event.sessionID, status: response.status }).pipe(
            Effect.andThen(stop(event.sessionID)),
          ),
      })
    })

    // A subagent's idle holding nothing back is its finish (it reports to its parent); a session's own items are what resume it.
    yield* ctx.session.hook("experimental.idle", (event) =>
      ctx.session.get({ sessionID: event.sessionID }).pipe(
        Effect.map((session) => Option.isSome(Option.fromUndefinedOr(session.parentID))),
        Effect.orElseSucceed(() => false),
        Effect.map((subagent) => heardIdle(waits, event.sessionID, subagent, event.background)),
        Effect.andThen(waits.save(event.sessionID)),
        Effect.andThen(
          Effect.suspend(() => {
            const heard = waits.of(event.sessionID)
            return turnEnded(event.sessionID, heard.background > 0 && heard.finished !== true)
          }),
        ),
      ))

    // Before each step's request: a waiting implementor whose own work runs asks for the hour on it.
    yield* ctx.session.hook("experimental.step", (event) => waits.stepping(event.sessionID))

    yield* Effect.forkScoped(
      ctx.event.subscribe({ types: [...WARM_EVENTS] }).pipe(
        Stream.runForEach((event) => {
          if (event.type === "experimental.job.updated") {
            const info = event.data.info
            return Effect.sync(() =>
              waits.job({ id: info.id, sessionID: String(info.sessionID), kind: info.kind, status: info.status, persistent: "persistent" in info && info.persistent === true }),
            )
          }
          const sessionID = event.data.sessionID
          if (event.type === "session.tool.called") {
            if (event.data.executed) return Effect.void
            waits.called(sessionID, event.data.id)
            return keepWarm.toolCalled(sessionID)
          }
          if (event.type === "session.tool.success" || event.type === "session.tool.failed") return Effect.sync(() => waits.settled(sessionID, event.data.id))
          if (event.type === "session.execution.started") {
            waits.began(sessionID)
            return waits.save(sessionID).pipe(Effect.andThen(keepWarm.began(sessionID)))
          }
          if (event.type === "session.deleted" || event.type === "session.archived") {
            waits.removed(sessionID)
            footprints.delete(sessionID)
            return waits.save(sessionID).pipe(
              Effect.andThen(ctx.storage.remove(FOOTPRINT + sessionID).pipe(Effect.ignoreCause)),
              Effect.andThen(keepWarm.removed(sessionID)),
            )
          }
          if (event.type === "session.step.ended") return keepWarm.stepEnded(sessionID, event.data.tokens.cache.read + event.data.tokens.cache.write)
          return keepWarm.ended(sessionID)
        }),
        Effect.ignoreCause,
      ),
      { startImmediately: true },
    )
    yield* keepWarm.start
    // Over the Sabbath's rest no agent works: every schedule ends as it begins.
    yield* Effect.forkScoped(keepWarm.rests((t) => restOf(t)), { startImmediately: true })
    return keepWarm
  })
