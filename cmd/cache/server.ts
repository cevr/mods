/**
 * The cache mod's server plugin: the request ledger. The composition root of
 * the server half (the TUI half is `tui.tsx`). It fingerprints each model
 * request a session sends (`@dotfiles/opencode-cache/fingerprint`: the tools,
 * the system prompt by paragraph, each message part, hashed), joins it to the
 * step's usage when the step ends, and judges it against the session's request
 * before (`@dotfiles/opencode-cache/request-log`): a hit, or a miss by expiry,
 * a pool login move, a compaction, a changed prefix (naming the first segment
 * that changed and about how many tokens in), or an unchanged prefix the cache
 * still lost. Each judged request is a line in the ledger
 * (`~/.cache/opencode-cache-ledger/ledger.jsonl`, `scripts/cache-ledger.ts`
 * sums it), and the TUI reads a session's causes over the
 * `dotfiles-opencode.cache` RPC.
 *
 * - `model.request` (a primary or compaction request): the pool's credential
 *   and cache-lifetime headers, kept for the session's next `http.request`
 *   (the auth plugin strips them before this plugin's `http.request` runs).
 * - `http.request` (a primary or compaction request): the body is read from a
 *   copy of the request and fingerprinted; the login is the pool's credential,
 *   the lifetime the body's cache markers' `ttl` (the pool's cache-lifetime
 *   header wins). The request itself is sent as it was.
 * - `session.step.ended`, `session.step.failed`, `session.compaction.ended`:
 *   the waiting request is judged with the usage the event carries, or dropped.
 *
 * The same RPC tells when a session's newest primary request went out and the
 * lifetime its cache was written for (`clock`), and each one as it goes out
 * (event `sent`, `kept`: this plugin decides that cache's warmth, so the
 * kernel's status stands down).
 *
 * Keep-warm (mods/cache/keep-warm.ts decides, keep-warm-model.ts runs it): a
 * session whose Anthropic cache is about to lapse while it waits on a running
 * subagent gets one ping (`session.generate`: its own context and a short
 * prompt, no history), only while the pings until its resume cost less than
 * one rewrite. The ping's `http.request` must read what the session's newest
 * primary request cached (same model, lifetime, prefix) or it is refused; the
 * auth plugin asks it for the smallest output (`x-opencode-keep-warm`); its
 * cost goes to the pool as a keep-warm step.
 *
 * The lever: the subagent tool takes `cacheLifetime` ("5m" | "1h" where the
 * provider offers both, mods/pool/lifetimes.ts), kept in the child's metadata.
 *
 * Options (all optional; an absent one takes its default, a malformed one stops the plugin):
 * - `dir`: the ledger's directory; default `~/.cache/opencode-cache-ledger`.
 * - `host`: the host name each line carries; default the machine's.
 */
import { hostname } from "node:os"
import { join } from "node:path"
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Clock, Context, Effect, Layer, Option, Schema, Stream } from "effect"
import * as LedgerFile from "@dotfiles/opencode-cache/filestore/request-log"
import * as KeepWarmModel from "@dotfiles/opencode-cache/keep-warm-model"
import { chooseLifetime, SESSION_LIFETIME_KEY } from "@dotfiles/opencode-cache/lifetimes"
import { firstChange, lifetime, type Segment, segments } from "@dotfiles/opencode-cache/fingerprint"
import * as Model from "@dotfiles/opencode-cache/model"
import { hostFrom, schedulesFrom } from "@dotfiles/opencode-cache/opencode/keep-warm"
import { sentPlacementOf } from "@dotfiles/opencode-cache/pool/placement"
import { CACHE_LEDGER, StepsQuery, type Tokens } from "@dotfiles/opencode-cache/request-log"
import type { RequestLog, WarmHost } from "@dotfiles/opencode-cache/service"

/** The pool's header naming the login a request goes out on (cmd/pool); its auth plugin strips it later. */
export const CREDENTIAL_HEADER = "x-opencode-credential-id"
/** The pool's header naming the lifetime a request's cache is written for (cmd/pool). */
export const CACHE_TTL_HEADER = "x-opencode-cache-ttl"
/** The header marking the keep-warm ping for the auth plugin, which asks for the smallest output and strips it. */
export const KEEP_WARM_HEADER = "x-opencode-keep-warm"

const withDefault =
  <A>(fallback: A) =>
  <S extends Schema.Codec<A, any, never, never>>(schema: S) =>
    schema.pipe(Schema.withDecodingDefaultType(Effect.succeed(fallback)))

export const Options = Schema.Struct({
  dir: Schema.NonEmptyString.pipe(withDefault(LedgerFile.DEFAULT_DIR)),
  host: Schema.NonEmptyString.pipe(withDefault(hostname())),
})
export type Options = typeof Options.Type

/** What the plugin keeps its lines in. */
export type Externals = RequestLog

/** The ledger as the plugin keeps it, a JSONL file in the options' directory. */
export const live = (options: Options): Layer.Layer<Externals> => LedgerFile.layer(join(options.dir, LedgerFile.FILE_NAME))

const decodeSteps = Schema.decodeUnknownOption(StepsQuery)

const tokensOf = (tokens: { readonly input: number; readonly cache: { readonly read: number; readonly write: number } }): Tokens => ({
  prompt: tokens.input + tokens.cache.read + tokens.cache.write,
  read: tokens.cache.read,
  write: tokens.cache.write,
})

/** The request's body as JSON, from a copy; undefined when it has none or it is not JSON. */
// A body already read (a host that hands the hook a consumed request) is none, never the hook's death.
const bodyOf = (request: Request) =>
  Effect.promise(async (): Promise<unknown> => {
    try {
      return JSON.parse(await request.clone().text()) as unknown
    } catch {
      return undefined
    }
  })

const EVENTS = ["session.step.ended", "session.step.failed", "session.compaction.ended"] as const
const WARM_EVENTS = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.ended",
  "session.deleted",
] as const

/** The ping and its report to the pool, when a test puts its own in (the simulated host offers no `session.generate`). */
export type Pinging = (ctx: Plugin.Context) => Partial<Pick<WarmHost["Service"], "ping" | "spent">>

/** What a request reads from the cache, as this plugin's `http.request` hook sees it: compared between a ping and the request before. */
interface Shape {
  readonly segments: ReadonlyArray<Segment>
  /** Its cache markers' lifetimes, in order. */
  readonly ttls: string
  readonly model: string
  /** The pool's lifetime header in `model.request`. */
  readonly named?: string
}

/** The host's subagent tool, and the field the lever adds to it. */
const SUBAGENT = "subagent"
const LIFETIME_FIELD = "cacheLifetime"
const LifetimeField = Schema.optionalKey(Schema.String).annotate({
  description:
    'The prompt-cache lifetime the subagent\'s requests write, where its provider offers a choice (Anthropic: "5m" or "1h"). Leave it out for the role\'s default. An hour costs 2x input to write against 1.25x, and pays when the subagent idles longer than 5 minutes between requests.',
})

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** A tool's input that is a struct schema (the host's subagent input is one), which fields can be added to. */
const isStruct = (input: Tool.Info["input"]): input is Schema.Struct<{ readonly [field: string]: Schema.Codec<unknown, unknown> }> =>
  Schema.isSchema(input) && "mapFields" in input && "fields" in input

/** The subagent tool's input with `cacheLifetime`, when the host's input is a struct; any other input is kept as it is. */
const withLifetime = (input: Tool.Info["input"]): Tool.Info["input"] =>
  isStruct(input) ? input.mapFields((fields) => ({ ...fields, [LIFETIME_FIELD]: LifetimeField })) : input

/** Why a ping would not read the session's cached prefix, or none when it would. */
export const pingMismatch = (primary: Shape | undefined, ping: Shape): string | undefined => {
  if (primary === undefined) return "no request of the session was seen"
  if (primary.model !== ping.model) return "another model"
  if (primary.named !== ping.named || primary.ttls.length === 0 || !sameLifetimes(primary.ttls, ping.ttls)) return "another cache lifetime"
  const change = firstChange(primary.segments, ping.segments)
  return change === undefined ? undefined : `a changed prefix at ${change.segment}`
}

/** Every marker of the ping asks the lifetime the session's request asked. */
const sameLifetimes = (primary: string, ping: string) => {
  const ours = new Set(JSON.parse(primary) as ReadonlyArray<string | null>)
  const theirs = JSON.parse(ping) as ReadonlyArray<string | null>
  return ours.size === 1 && theirs.length > 0 && theirs.every((ttl) => ours.has(ttl))
}

const markerTtlsOf = (body: unknown): string => {
  const found: Array<string | null> = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit)
    if (typeof value !== "object" || value === null) return
    for (const [key, inner] of Object.entries(value)) {
      if (key === "cache_control" && typeof inner === "object" && inner !== null) {
        const ttl = (inner as { readonly ttl?: unknown }).ttl
        found.push(typeof ttl === "string" ? ttl : null)
      } else visit(inner)
    }
  }
  visit(body)
  return JSON.stringify(found)
}

/** The plugin on `externals`: the JSONL file in OpenCode, memory in the seam test. */
export const make = (externals: (options: Options) => Layer.Layer<Externals>, pinging: Pinging = () => ({})) =>
  Plugin.define({
    id: "dotfiles-opencode.cache",
    effect: Effect.fn("Cache.plugin")(function* (ctx) {
      const options = yield* Schema.decodeUnknownEffect(Options)(ctx.options).pipe(
        Effect.mapError((error) => new Error(`dotfiles-opencode.cache: invalid options: ${error.message}`)),
        Effect.orDie,
      )
      const services = yield* Layer.build(Model.layer(options.host).pipe(Layer.provide(externals(options))))
      const recorder = Context.get(services, Model.Recorder)
      // Keep-warm: this copy keeps warm the sessions whose requests its own hooks saw (every copy hears every event).
      const here = `${ctx.location.workspaceID ?? ""}:${ctx.location.directory}`
      const warm = yield* Layer.build(
        KeepWarmModel.layer(here).pipe(Layer.provide(Layer.merge(schedulesFrom(ctx), hostFrom(ctx, pinging(ctx))))),
      )
      const keepWarm = Context.get(warm, KeepWarmModel.KeepWarm)
      const scope = yield* Effect.scope

      // A malformed question names no session: it has no steps, and no clock.
      const ledger = yield* ctx.rpc
        .register(CACHE_LEDGER, {
          steps: (input) => Option.match(decodeSteps(input), { onNone: () => Effect.succeed({ steps: [] }), onSome: ({ sessionID }) => recorder.steps(sessionID) }),
          clock: (input) =>
            Option.match(decodeSteps(input), {
              onNone: () => Effect.succeed({}),
              onSome: ({ sessionID }) => recorder.clock(sessionID).pipe(Effect.map(Option.getOrElse(() => ({})))),
            }),
        })
        .pipe(Effect.orDie)

      // A title's or a generate call's request runs on its own prompt, outside the conversation's cache.
      const conversational = (kind: string) => kind === "primary" || kind === "compaction"
      // The pool names a request's login and lifetime in `model.request`, which runs for every plugin before any
      // `http.response`; the auth plugin's `http.request` strips both headers. So they are
      // read here, after the pool's (set up before this one too), and joined to the session's next request.
      const placed = new Map<string, { readonly login?: string; readonly ttl?: string }>()
      const nonEmpty = (value: string | undefined) => (value === undefined || value.trim() === "" ? undefined : value.trim())
      // What the session's newest primary request reads, and the pool's lifetime for it and for a ping under way.
      const shapes = new Map<string, Shape>()
      const named = new Map<string, string | undefined>()
      yield* ctx.session.hook("model.request", (event) =>
        Effect.sync(() => {
          if (event.kind === "generate" && keepWarm.pinging(event.sessionID)) {
            event.headers[KEEP_WARM_HEADER] = "1"
            named.set(`ping:${event.sessionID}`, nonEmpty(event.headers[CACHE_TTL_HEADER]))
            return
          }
          if (event.kind === "primary") named.set(event.sessionID, nonEmpty(event.headers[CACHE_TTL_HEADER]))
          if (!conversational(event.kind)) return
          const login = nonEmpty(event.headers[CREDENTIAL_HEADER])
          const ttl = nonEmpty(event.headers[CACHE_TTL_HEADER])
          placed.set(event.sessionID, { ...(login === undefined ? {} : { login }), ...(ttl === undefined ? {} : { ttl }) })
        }),
      )

      /**
       * A primary request went out: told to whoever keeps the session's clock. A request whose cache markers name its
       * lifetime (Anthropic's) opens keep-warm's window and is told `kept`: this plugin decides that cache's warmth, so
       * the kernel's status stands down; one cached by the provider's own unwritten rules is never pinged and not kept.
       */
      const told = (sessionID: string, request: { readonly model: string; readonly agent: string; readonly login?: string; readonly explicit: boolean }) =>
        recorder.clock(sessionID).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (clock) =>
                ledger.events.emit("sent", { sessionID, ...clock, ...(request.explicit ? { kept: true } : {}) }).pipe(
                  Effect.andThen(
                    request.explicit
                      ? keepWarm.requested({ sessionID, at: clock.at, ttlMs: clock.ttlMs, model: request.model, agent: request.agent, ...(request.login === undefined ? {} : { login: request.login }) })
                      : Effect.void,
                  ),
                ),
            }),
          ),
          Effect.ignore,
        )

      /** What a request's body reads from the cache, as this hook sees it. */
      const shapeOf = (body: unknown, model: string, pool: string | undefined): Shape => ({
        segments: segments(body),
        ttls: markerTtlsOf(body),
        model,
        ...(pool === undefined ? {} : { named: pool }),
      })

      // The keep-warm ping goes out only when it reads what the session's newest primary request cached: the same
      // model, lifetime and prefix, as this same hook saw both (whichever side of the auth plugin's rewrite it runs).
      // A primary request's body is read off its path, never between the pool's final hook and the handoff.
      yield* ctx.session.hook("http.request", (event) => {
        const model = `${event.model.providerID}/${event.model.id}`
        if (event.kind === "primary") {
          const pool = named.get(event.sessionID)
          return bodyOf(event.request).pipe(
            Effect.tap((body) => Effect.sync(() => shapes.set(event.sessionID, shapeOf(body, model, pool)))),
            Effect.forkIn(scope),
            Effect.asVoid,
          )
        }
        if (event.kind !== "generate" || !keepWarm.pinging(event.sessionID)) return Effect.void
        return Effect.gen(function* () {
          const body = yield* bodyOf(event.request)
          const why = pingMismatch(shapes.get(event.sessionID), shapeOf(body, model, named.get(`ping:${event.sessionID}`)))
          if (why === undefined) return
          const now = yield* Clock.currentTimeMillis
          yield* Effect.logWarning("keep-warm: the ping would write a new cache, not read it; refused", { sessionID: event.sessionID, why })
          event.refuse = { reason: `keep-warm ping refused: ${why}`, until: now }
        })
      })

      // Observe the request after it entered transport; cache tracking must not
      // introduce a body read between the pool's final hook and that handoff.
      yield* ctx.session.hook("http.response", (event) => {
        if (!conversational(event.kind)) return Effect.void
        const actual = Option.getOrUndefined(sentPlacementOf(event.request))
        const pool = placed.get(event.sessionID)
        placed.delete(event.sessionID)
        return bodyOf(event.request).pipe(
          Effect.flatMap((body) => {
            const found = segments(body)
            if (found.length === 0) return Effect.void
            // Headers still on the request: this hook ran before the auth plugin's, or no auth plugin strips them.
            const login = nonEmpty(event.request.headers.get(CREDENTIAL_HEADER) ?? undefined) ?? actual?.credentialID ?? pool?.login
            const ttl = nonEmpty(event.request.headers.get(CACHE_TTL_HEADER) ?? undefined) ?? actual?.cacheTTL ?? pool?.ttl
            const primary = event.kind !== "compaction"
            const life = lifetime(body, ttl)
            return recorder
              .sent(event.sessionID, {
                kind: primary ? "primary" : "compaction",
                agent: event.agent,
                model: `${event.model.providerID}/${event.model.id}`,
                ...(login === undefined ? {} : { login }),
                ttlMs: life.ttlMs,
                segments: found,
              })
              .pipe(
                Effect.andThen(() => {
                  if (!primary) return Effect.void
                  return told(event.sessionID, { model: `${event.model.providerID}/${event.model.id}`, agent: event.agent, explicit: life.explicit, ...(login === undefined ? {} : { login }) })
                }),
              )
          }),
        )
      })

      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: [...EVENTS] }).pipe(
          Stream.runForEach((event) => {
            if (event.type === "session.step.ended")
              return recorder.stepEnded(event.data.sessionID, event.data.assistantMessageID, tokensOf(event.data.tokens))
            if (event.type === "session.step.failed") return recorder.stepFailed(event.data.sessionID)
            // A compaction that reported no usage leaves nothing to judge: its request is dropped.
            const tokens = event.data.tokens
            return tokens === undefined ? recorder.stepFailed(event.data.sessionID) : recorder.compacted(event.data.sessionID, tokensOf(tokens))
          }),
          Effect.ignoreCause,
        ),
        { startImmediately: true },
      )

      // Keep-warm hears turns begin and end in every session (a subagent's arms its parent), each step's cached prefix,
      // and a deleted session; at the start it arms every schedule kept across the stop.
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: [...WARM_EVENTS] }).pipe(
          Stream.runForEach((event) => {
            const sessionID = event.data.sessionID
            if (event.type === "session.execution.started") return keepWarm.began(sessionID)
            if (event.type === "session.deleted") return keepWarm.removed(sessionID)
            if (event.type === "session.step.ended") return keepWarm.stepEnded(sessionID, event.data.tokens.cache.read + event.data.tokens.cache.write)
            return keepWarm.ended(sessionID)
          }),
          Effect.ignoreCause,
        ),
        { startImmediately: true },
      )
      yield* keepWarm.start

      // The lever: the subagent tool takes `cacheLifetime`, one the child's provider offers (the lifetime table,
      // mods/pool/lifetimes.ts); any other is refused naming those. The chosen one is kept in the child's metadata,
      // which the auth plugin writes on its requests and the pool holds it by. Absent, the role's default stands.
      yield* ctx.tool.transform((editor) =>
        editor.update(SUBAGENT, (tool) => {
          const execute = tool.execute
          tool.input = withLifetime(tool.input)
          tool.execute = (input, context) =>
            Effect.gen(function* () {
              const asked = isObject(input) && typeof input[LIFETIME_FIELD] === "string" ? input[LIFETIME_FIELD] : undefined
              if (asked === undefined) return yield* execute(input, context)
              const providerID = yield* providerOf(input, context.sessionID)
              const choice = chooseLifetime(providerID, asked)
              if (choice._tag === "Unoffered") return yield* new Tool.Error({ message: choice.message })
              const { [LIFETIME_FIELD]: _asked, ...rest } = input as Record<string, unknown>
              // The host's tool names the child in its first progress, before it prompts and starts it: the lifetime is
              // kept there, so the child's first request already carries it.
              const kept = new Set<string>()
              const keep = (child: string) =>
                Effect.gen(function* () {
                  if (kept.has(child)) return
                  kept.add(child)
                  const sessionID = child as Parameters<typeof ctx.session.get>[0]["sessionID"]
                  const metadata = yield* ctx.session.get({ sessionID }).pipe(
                    Effect.map((session) => session.metadata ?? {}),
                    Effect.orElseSucceed(() => ({})),
                  )
                  yield* ctx.session.update({ sessionID, metadata: { ...metadata, [SESSION_LIFETIME_KEY]: choice.lifetime } }).pipe(
                    Effect.catchCause((cause) => Effect.logWarning("cache: could not keep the subagent's cache lifetime", { child, cause })),
                  )
                })
              const progress: typeof context.progress = (update) =>
                Effect.andThen(isObject(update) && typeof update.sessionID === "string" ? keep(update.sessionID) : Effect.void, context.progress(update))
              const result = yield* execute(rest as typeof input, { ...context, progress })
              const output = result.output
              if (isObject(output) && typeof output.sessionID === "string") yield* keep(output.sessionID)
              return result
            })
        }),
      )

      /** The provider the child runs on: the call's `model` ("providerID/modelID"), else the parent's. */
      const providerOf = (input: unknown, parentID: string) => {
        const model = isObject(input) && typeof input.model === "string" ? input.model : undefined
        if (model !== undefined && model.includes("/")) return Effect.succeed(model.split("/")[0] ?? "")
        return ctx.session.get({ sessionID: parentID as Parameters<typeof ctx.session.get>[0]["sessionID"] }).pipe(
          Effect.map((session) => session.model?.providerID ?? ""),
          Effect.orElseSucceed(() => ""),
        )
      }
    }),
  })

export default make(live)
