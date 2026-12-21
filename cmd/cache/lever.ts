// The lever: the subagent tool takes `cacheLifetime`, one the child's provider offers (the lifetime table,
// mods/pool/lifetimes.ts); any other is refused naming those. The chosen one is kept in the child's metadata, which the
// auth plugin writes on the child's requests and the pool holds the child by. Absent, the role's default stands.
//
// The host's tool names the child in its first progress, before it prompts and starts it: the lifetime is kept there,
// so the child's first request already carries it.
//
// Without the lever, an implementor or verifier subagent holds the hour from its first request where its provider
// offers it (`hourFromTheFirstRequest`, mods/cache/waiting-lifetime.ts): before each step's request
// (`experimental.step`, which the host awaits before the pool reads the lifetime, the first step's too) a session that
// chose none gets `cacheTTL: "1h"`, and keeps it: no request of it switches lifetimes on a live cache.
import { type Plugin, Tool } from "@opencode/plugin/effect"
import { Effect, Option, Schema } from "effect"
import { chooseLifetime, type CacheLifetime, OFFERED, SESSION_LIFETIME_KEY } from "@dotfiles/opencode-cache/pool/lifetimes"
import { asksForTheHour, HOUR } from "@dotfiles/opencode-cache/waiting-lifetime"

/** The host's subagent tool, and the field the lever adds to it. */
const SUBAGENT = "subagent"
const LifetimeField = Schema.optionalKey(Schema.String).annotate({
  description:
    'The prompt-cache lifetime the subagent\'s requests write, where its provider offers a choice (Anthropic: "5m" or "1h"). Leave it out for the role\'s default. An hour costs 2x input to write against 1.25x, and pays when the subagent idles longer than 5 minutes between requests.',
})

/** What the lever reads of a call's input: the lifetime asked and the model named. */
const decodeAsked = Schema.decodeUnknownOption(Schema.Struct({ cacheLifetime: Schema.String, model: Schema.optionalKey(Schema.String) }))
/** A progress or an answer that names the child. */
const decodeChild = Schema.decodeUnknownOption(Schema.Struct({ sessionID: Schema.String }))

/** The host's session id, as its API takes one. */
const HostSessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const decodeSessionID = Schema.decodeUnknownEffect(HostSessionID)

/** A tool's input that is a struct schema (the host's subagent input is one), which fields can be added to. */
const isStruct = (input: Tool.Info["input"]): input is Schema.Struct<{ readonly [field: string]: Schema.Codec<unknown, unknown> }> =>
  Schema.isSchema(input) && "mapFields" in input && "fields" in input

/** The subagent tool's input with `cacheLifetime`, when the host's input is a struct; any other input is kept as it is. */
const withLifetime = (input: Tool.Info["input"]): Tool.Info["input"] => {
  if (isStruct(input)) return input.mapFields((fields) => ({ ...fields, cacheLifetime: LifetimeField }))
  return input
}

/** The subagent tool, taking `cacheLifetime`, for as long as the plugin runs. */
export const lever = (ctx: Plugin.Context) => {
  /** The provider the child runs on: the call's `model` ("providerID/modelID"), else the parent's. */
  const providerOf = (model: Option.Option<string>, parentID: string) =>
    Option.match(Option.filter(model, (named) => named.includes("/")), {
      onSome: (named) => Effect.succeed(named.slice(0, named.indexOf("/"))),
      onNone: () =>
        decodeSessionID(parentID).pipe(
          Effect.flatMap((id) => ctx.session.get({ sessionID: id })),
          Effect.map((session) => Option.getOrElse(Option.map(Option.fromUndefinedOr(session.model), (ref) => String(ref.providerID)), () => "")),
          Effect.orElseSucceed(() => ""),
        ),
    })

  /** The child's metadata with the chosen lifetime in it; a child the host cannot update keeps the role's default. */
  const keep = (lifetime: CacheLifetime, kept: Set<string>) => (child: string) =>
    Effect.gen(function* () {
      if (kept.has(child)) return
      kept.add(child)
      const sessionID = yield* decodeSessionID(child)
      const metadata = yield* ctx.session.get({ sessionID }).pipe(
        Effect.map((session) => Option.getOrElse(Option.fromUndefinedOr(session.metadata), () => ({}))),
        Effect.orElseSucceed(() => ({})),
      )
      yield* ctx.session.update({ sessionID, metadata: { ...metadata, [SESSION_LIFETIME_KEY]: lifetime } })
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("cache: could not keep the subagent's cache lifetime", { child, cause })))

  return ctx.tool.transform((editor) =>
    editor.update(SUBAGENT, (tool) => {
      const execute = tool.execute
      tool.input = withLifetime(tool.input)
      tool.execute = (input, context) =>
        Option.match(decodeAsked(input), {
          onNone: () => execute(input, context),
          onSome: (asked) =>
            Effect.gen(function* () {
              const choice = chooseLifetime(yield* providerOf(Option.fromUndefinedOr(asked.model), context.sessionID), asked.cacheLifetime)
              if (choice._tag === "Unoffered") return yield* new Tool.Error({ message: choice.message })
              const keepOn = keep(choice.lifetime, new Set())
              const progress: typeof context.progress = (update) =>
                Effect.andThen(Option.match(decodeChild(update), { onNone: () => Effect.void, onSome: ({ sessionID }) => keepOn(sessionID) }), context.progress(update))
              const result = yield* execute(input, { ...context, progress })
              yield* Option.match(decodeChild(result.output), { onNone: () => Effect.void, onSome: ({ sessionID }) => keepOn(sessionID) })
              return result
            }),
        })
    }),
  )
}

/** An implementor or verifier subagent that chose no lifetime gets the hour before its first request, and keeps it. */
export const hourFromTheFirstRequest = (ctx: Plugin.Context) =>
  ctx.session.hook("experimental.step", (event) =>
    Effect.gen(function* () {
      const session = yield* ctx.session.get({ sessionID: event.sessionID })
      const metadata = Option.getOrElse(Option.fromUndefinedOr(session.metadata), (): Record<string, Schema.Json> => ({}))
      const asks = asksForTheHour({
        subagent: Option.isSome(Option.fromUndefinedOr(session.parentID)),
        agent: Option.getOrElse(Option.map(Option.fromUndefinedOr(session.agent), String), () => ""),
        offered: Option.getOrElse(
          Option.flatMap(Option.fromUndefinedOr(session.model), (model) => Option.fromUndefinedOr(OFFERED[String(model.providerID)])),
          (): ReadonlyArray<string> => [],
        ),
        chosen: Option.isSome(Option.fromUndefinedOr(metadata[SESSION_LIFETIME_KEY])),
      })
      if (!asks) return
      yield* ctx.session.update({ sessionID: event.sessionID, metadata: { ...metadata, [SESSION_LIFETIME_KEY]: HOUR } })
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("cache: could not give the subagent the hour", { sessionID: event.sessionID, cause }))),
  )
