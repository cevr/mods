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
 * - `session.step.started` of a provider whose turns run outside the host
 *   (Antigravity's agy): the step stands for its request, with no prompt.
 *   A gzip-encoded body (OpenCode Go's) is read decoded.
 *
 * The same RPC tells when a session's newest primary request went out and the
 * lifetime its cache was written for (`clock`), and each one as it goes out
 * (event `sent`, `kept`: this plugin decides that cache's warmth, so the
 * kernel's status stands down).
 *
 * Keep-warm (keep-warm.ts): a
 * session whose Anthropic cache is about to lapse while it waits on a running
 * subagent gets one ping (`session.generate`: its own context and a short
 * prompt, no history), only while the pings until its resume cost less than
 * one rewrite. The ping's `http.request` must read what the session's newest
 * primary request cached (same model, lifetime, prefix) or it is refused; the
 * auth plugin asks it for the smallest output (`x-opencode-keep-warm`); its
 * cost goes to the pool as a keep-warm step.
 *
 * The lever (lever.ts): the subagent tool takes `cacheLifetime` ("5m" | "1h"
 * where the provider offers both, mods/pool/lifetimes.ts), kept in the
 * child's metadata.
 *
 * Options (all optional; an absent one takes its default, a malformed one stops the plugin):
 * - `dir`: the ledger's directory; default `~/.cache/opencode-cache-ledger`.
 * - `host`: the host name each line carries; default the machine's.
 */
import { hostname } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin/effect"
import { Context, Effect, Layer, Option, Schema, Stream } from "effect"
import * as LedgerFile from "@dotfiles/opencode-cache/filestore/request-log"
import { lifetime, segments } from "@dotfiles/opencode-cache/fingerprint"
import * as Model from "@dotfiles/opencode-cache/model"
import type { WarmSchedule } from "@dotfiles/opencode-cache/service"
import { sentPlacementOf } from "@dotfiles/opencode-cache/pool/placement"
import { CACHE_LEDGER, StepsQuery, type Tokens } from "@dotfiles/opencode-cache/request-log"
import { keepWarmOf, type Pinging } from "./keep-warm.ts"
import { lever } from "./lever.ts"
import type { RequestLog } from "@dotfiles/opencode-cache/service"

/** The pool's header naming the login a request goes out on (cmd/pool); its auth plugin strips it later. */
export const CREDENTIAL_HEADER = "x-opencode-credential-id"
/** The pool's header naming the lifetime a request's cache is written for (cmd/pool). */
export const CACHE_TTL_HEADER = "x-opencode-cache-ttl"
export { KEEP_WARM_HEADER, type Pinging } from "./keep-warm.ts"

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

const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** The text of a copy of the request's body, gzip-decoded when it says so (OpenCode Go's goes out gzip-encoded). */
const textOf = (request: Request): Promise<string> => {
  const copy = request.clone()
  const gzipped = Option.exists(Option.fromNullishOr(copy.headers.get("content-encoding")), (encoding) => encoding.trim().toLowerCase() === "gzip")
  return Option.match(Option.filter(Option.fromNullishOr(copy.body), () => gzipped), {
    onNone: () => copy.text(),
    onSome: (body) => new Response(body.pipeThrough(new DecompressionStream("gzip"))).text(),
  })
}

/** The request's body as JSON, from a copy; undefined when it has none, was read already, or is not JSON. */
const bodyOf = (request: Request) =>
  Effect.tryPromise(() => textOf(request)).pipe(
    Effect.option,
    Effect.map((text) => Option.getOrUndefined(Option.flatMap(text, decodeBody))),
  )

const EVENTS = ["session.step.started", "session.step.ended", "session.step.failed", "session.compaction.ended"] as const

/**
 * The provider whose turns run in agy's own loop (cmd/acp-agent): the host sends no request of them, so a step of it
 * stands for its request, with no prompt to fingerprint, cached by the provider's own rules.
 */
const EXTERNAL_PROVIDERS: ReadonlySet<string> = new Set(["antigravity"])

/** The plugin on `externals`: the JSONL file in OpenCode, memory in the seam test; a test's own ping in `pinging`. */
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
      const keepWarm = yield* keepWarmOf(ctx, pinging, CACHE_TTL_HEADER, recorder.pinged, recorder.turnEnded)
      yield* lever(ctx)

      // A title's or a generate call's request runs on its own prompt, outside the conversation's cache.
      const conversational = (kind: string) => kind === "primary" || kind === "compaction"
      // The pool names a request's login and lifetime in `model.request`, which runs for every plugin before any
      // `http.response`; the auth plugin's `http.request` strips both headers. So they are
      // read here, after the pool's (set up before this one too), and joined to the session's next request.
      const placed = new Map<string, { readonly login?: string; readonly ttl?: string }>()
      const nonEmpty = (value: string | undefined) => (value === undefined || value.trim() === "" ? undefined : value.trim())
      // Each step's hook comes before its request: the request it sends is a new one, not a retry of the one before,
      // whose step's end may yet reach this plugin's events after it.
      yield* ctx.session.hook("experimental.step", (event) => recorder.stepping(event.sessionID))
      yield* ctx.session.hook("model.request", (event) =>
        Effect.sync(() => {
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
      const told = (sessionID: string, request: Pick<WarmSchedule, "model" | "agent" | "login"> & { readonly explicit: boolean }) =>
        recorder.clock(sessionID).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (clock) => {
                if (!request.explicit) return ledger.events.emit("sent", { sessionID, ...clock })
                return ledger.events.emit("sent", { sessionID, ...clock, kept: true }).pipe(Effect.andThen(keepWarm.requested({ sessionID, at: clock.at, ttlMs: clock.ttlMs, model: request.model, agent: request.agent, login: request.login })))
              },
            }),
          ),
          Effect.ignore,
        )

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
            const model = `${event.model.providerID}/${event.model.id}`
            return recorder
              .sent(event.sessionID, {
                kind: primary ? "primary" : "compaction",
                agent: event.agent,
                model,
                ...(login === undefined ? {} : { login }),
                ttlMs: life.ttlMs,
                segments: found,
              })
              .pipe(
                Effect.andThen(() => {
                  if (!primary) return Effect.void
                  return told(event.sessionID, { model, agent: Option.some(event.agent), login: Option.fromUndefinedOr(login), explicit: life.explicit })
                }),
              )
          }),
        )
      })

      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: [...EVENTS] }).pipe(
          Stream.runForEach((event) => {
            if (event.type === "session.step.started") {
              const { sessionID, agent, model } = event.data
              if (!EXTERNAL_PROVIDERS.has(model.providerID)) return Effect.void
              return recorder.sent(sessionID, { kind: "primary", agent, model: `${model.providerID}/${model.id}`, ttlMs: lifetime({}).ttlMs, segments: [] })
            }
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
    }),
  })

export default make(live)
