/**
 * Memory as an OpenCode server plugin. The composition root: it opens the
 * host's memory file (`@dotfiles/opencode-memory/sqlite/store`), builds the
 * memory model (`@dotfiles/opencode-memory/model`) on it and OpenCode's
 * sessions, registers the tools and adds the digest to each request.
 *
 * - `memory_save({ text, scope?, tags?, id? })`, `memory_search({ query, limit? })`,
 *   `memory_forget({ id })`: direct tools, so a kernel cell reaches them as
 *   `tools.memory_save(...)` and the rest. A subagent searches; only a main
 *   session saves and forgets.
 * - The `context`, `compaction` and `generate` hooks (every request that sends
 *   the session's conversation: a primary one, a compaction's summary, a
 *   generate on the session's context): the session's digest, chosen at its
 *   first request and kept in the file, goes last in the system prompt, the
 *   same text on every request of the session so the cached prefix holds. A
 *   title request, on a prompt of its own, gets none.
 *
 * Options (all optional; an absent one takes its default, a malformed one stops the plugin):
 * - `path`: the SQLite file; default `$XDG_STATE_HOME/opencode-memory/memory.db`.
 * - `digestNotes`: the most notes a digest holds; default 30.
 * - `digestChars`: the most characters its note lines take; default 4000 (about 1k tokens).
 * - `host`: the host name a recall reference starts with (`<host>:ses_…/msg_…`); default this machine's short name.
 *
 * - `retention`: whether passes remove old session trees (./retention.ts); default `RETENTION_ON` (on).
 * - `retentionDays`: the days a host keeps; default 30. `retentionTrees`: trees a pass removes at most; default 5.
 * - `retentionEveryMs`: ms between passes; default a minute. `retentionBusy`: running sessions that skip a pass; default 3.
 * - `retentionStartQuietMs`: ms after a start before the first pass; default three minutes (`START_QUIET_MS`).
 * - `retentionTrigger`: test only; with retention on, registers the pass trigger (./retention.ts `TRIGGER`): a pass on
 *   request, answered with its summary line. Default off.
 *
 * - `sessions_retention` (./retention.ts): a root's dry run of retention, on or off.
 * - `sessions_search`, `sessions_read` (./recall.ts): the fork's session search and read tools, behind its
 *   `sqlite_fts` flag, narrowed to the caller's scope, masked and capped; a kernel cell reaches them. After a
 *   compaction a session is told in one line that its earlier turns are one call away.
 */
import { Plugin, Tool } from "@opencode/plugin/effect"

import { Context, Deferred, Effect, Layer, Option, Schema, Stream } from "effect"
import { LIMITS } from "@dotfiles/opencode-memory/digest"
import * as Model from "@dotfiles/opencode-memory/model"
import { turnOf } from "@dotfiles/opencode-memory/note"
import { namedRange, refOf, savedRange } from "@dotfiles/opencode-memory/recall"
import {
  explain,
  FORGET,
  FORGET_DESCRIPTION,
  ForgetInput,
  forgotText,
  foundText,
  type Rejection,
  SAVE,
  SAVE_DESCRIPTION,
  savedText,
  SaveInput,
  SEARCH,
  SEARCH_DESCRIPTION,
  SearchInput,
} from "@dotfiles/opencode-memory/notebook"
import * as OpenCodeSessions from "@dotfiles/opencode-memory/opencode/sessions"
import * as OpenCodeRetention from "@dotfiles/opencode-memory/opencode/retention"
import * as Retention from "@dotfiles/opencode-memory/retention"
import { type MemoryStoreFailed, type NoteStore, RetentionHost, RetentionLedger, type Sessions, type SessionUnreadable } from "@dotfiles/opencode-memory/service"
import * as SqliteStore from "@dotfiles/opencode-memory/sqlite/store"
import { hostname } from "node:os"
import * as Recall from "./recall.ts"
import * as RetentionWiring from "./retention.ts"

type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]

/** A tool's or hook's session id, as the host's session calls take it. */
const idOf = (sessionID: string) => sessionID as SessionID

const withDefault =
  <A>(fallback: A) =>
  <S extends Schema.Codec<A, any, never, never>>(schema: S) =>
    schema.pipe(Schema.withDecodingDefaultType(Effect.succeed(fallback)))

const Positive = Schema.Number.check(Schema.isGreaterThan(0))

export const Options = Schema.Struct({
  path: Schema.optional(Schema.String),
  digestNotes: Positive.pipe(withDefault(LIMITS.notes)),
  digestChars: Positive.pipe(withDefault(LIMITS.chars)),
  host: Schema.NonEmptyString.pipe(withDefault(hostname().split(".")[0]?.toLowerCase() || "host")),
  retention: Schema.Boolean.pipe(withDefault(Retention.RETENTION_ON)),
  retentionDays: Positive.pipe(withDefault(Retention.RETENTION_DAYS)),
  retentionTrees: Positive.pipe(withDefault(Retention.TREES_PER_MINUTE)),
  retentionEveryMs: Positive.pipe(withDefault(Retention.PASS_EVERY_MS)),
  retentionBusy: Positive.pipe(withDefault(Retention.BUSY_RUNNING)),
  retentionStartQuietMs: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)).pipe(withDefault(Retention.START_QUIET_MS)),
  retentionTrigger: Schema.Boolean.pipe(withDefault(false)),
})
export type Options = typeof Options.Type

/** The outside systems memory runs on. */
export type Externals = NoteStore | Sessions | RetentionLedger | RetentionHost

/** A host's memory files: the store and retention's ledger on the file at a path. */
export type Files = (path: string) => Layer.Layer<NoteStore | RetentionLedger, MemoryStoreFailed>

/** The outside systems on a host whose memory files are `files`: the memory file the options name, and OpenCode's sessions. */
export const liveWith =
  (files: Files) =>
  (ctx: Plugin.Context, options: Options): Layer.Layer<Externals, MemoryStoreFailed> =>
    Layer.mergeAll(
      files(options.path ?? SqliteStore.defaultPath()),
      OpenCodeSessions.layer(
        (sessionID) => ctx.session.get({ sessionID: idOf(sessionID) }),
        (sessionID, metadata) => ctx.session.update({ sessionID: idOf(sessionID), metadata }),
      ),
      OpenCodeRetention.fromContext(ctx),
    )

/** The outside systems on this host: its memory file on disk and OpenCode's sessions. */
export const live = liveWith(SqliteStore.layer)

const messageOf = (failure: Rejection | MemoryStoreFailed | SessionUnreadable): string => {
  if (failure._tag === "MemoryStoreFailed") return `Memory could not be read or written: ${failure.message}`
  if (failure._tag === "SessionUnreadable") return `The session could not be read: ${failure.message}`
  return explain(failure)
}

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] })
const refused = (failure: Rejection | MemoryStoreFailed | SessionUnreadable) => new Tool.Error({ message: messageOf(failure), error: failure })

/** The plugin on `externals`: the host's file and sessions in OpenCode, a scratch store and stand-in sessions in the seam test. */
export const make = (externals: (ctx: Plugin.Context, options: Options) => Layer.Layer<Externals, MemoryStoreFailed>) =>
  Plugin.define({
    id: "dotfiles-opencode.memory",
    effect: Effect.fn("Memory.plugin")(function* (ctx) {
      const options = yield* Schema.decodeUnknownEffect(Options)(ctx.options ?? {}).pipe(
        Effect.mapError((error) => new Error(`dotfiles-opencode.memory: invalid options: ${error.message}`)),
        Effect.orDie,
      )
      const services = yield* Layer.build(
        Model.layer({ notes: options.digestNotes, chars: options.digestChars }).pipe(Layer.provideMerge(externals(ctx, options))),
      ).pipe(Effect.orDie)
      const memory = Context.get(services, Model.MemoryModel)
      const ledger = Context.get(services, RetentionLedger)
      const retention = Context.make(RetentionLedger, ledger).pipe(Context.add(RetentionHost, Context.get(services, RetentionHost)))
      const settings = {
        on: options.retention,
        days: options.retentionDays,
        trees: options.retentionTrees,
        busy: options.retentionBusy,
        leaseMs: options.retentionEveryMs * RetentionWiring.LEASE_PASSES,
      }

      /**
       * The user turn a save in message `caller` is made under, as the host's session store holds it: the reference the
       * note keeps. None, and the note keeps none, when the session's messages cannot be read.
       */
      const savedUnder = (sessionID: string, caller: string) =>
        ctx.session.context({ sessionID: idOf(sessionID) }).pipe(
          Effect.map((messages) => ({
            ref: Option.map(turnOf(messages, caller), (turn) => refOf(options.host, sessionID, Option.some(turn.id))),
            range: savedRange(options.host, sessionID, messages, caller),
          })),
          Effect.catchCause((cause) =>
            Effect.logWarning("memory: the saving turn was not read; the note keeps no reference", { sessionID, cause }).pipe(Effect.as({ ref: Option.none<string>(), range: Option.none<string>() })),
          ),
        )

      /** The range a save names (`range`), as a note keeps it; refused when it is no reference sessions_read takes. */
      const named = (text: string) =>
        Option.match(namedRange(text), {
          onNone: () => Effect.fail(new Tool.Error({ message: `range "${text}" is not a reference sessions_read takes (<host>:ses_…/msg_… or <host>:ses_…/msg_…..msg_…).` })),
          onSome: (range) => Effect.succeed(Option.some(range)),
        })

      yield* ctx.tool.transform((editor) => {
        editor.add({
          name: SAVE,
          description: SAVE_DESCRIPTION,
          input: SaveInput,
          options: { codemode: false },
          execute: (input, context) =>
            Effect.flatMap(Option.match(Option.fromUndefinedOr(input.range), { onNone: () => Effect.succeed(Option.none<string>()), onSome: named }), (asked) =>
              savedUnder(context.sessionID, context.messageID).pipe(
                Effect.flatMap((under) => memory.save(context.sessionID, input, under.ref, Option.orElse(asked, () => under.range))),
                Effect.map(savedText),
                Effect.map(text),
                Effect.mapError(refused),
              ),
            ),
        })
        editor.add({
          name: SEARCH,
          description: SEARCH_DESCRIPTION,
          input: SearchInput,
          options: { codemode: false },
          execute: (input, context) =>
            memory.search(context.sessionID, input).pipe(
              Effect.map((notes) => text(foundText(input.query, notes))),
              Effect.mapError(refused),
            ),
        })
        editor.add({
          name: FORGET,
          description: FORGET_DESCRIPTION,
          input: ForgetInput,
          options: { codemode: false },
          execute: (input, context) => memory.forget(context.sessionID, input).pipe(Effect.map(forgotText), Effect.map(text), Effect.mapError(refused)),
        })
        editor.add(RetentionWiring.tool(ctx, idOf, settings, retention))
      })

      // Retention: when off, no pass runs and nothing is removed (./retention.ts).
      // Retention ends when the server begins to shut down: its markers' sources close first, and no pass starts after.
      if (options.retention) {
        yield* RetentionWiring.watchStop
        const shut = yield* Deferred.make<void>()
        yield* Effect.forkScoped(ctx.event.subscribe({ types: ["location.shutdown"] }).pipe(Stream.take(1), Stream.runDrain, Effect.andThen(Deferred.complete(shut, Effect.void)), Effect.ignoreCause))
        const timing = { everyMs: options.retentionEveryMs, startQuietMs: options.retentionStartQuietMs }
        const closing = {
          wait: Effect.race(RetentionWiring.stopped, Deferred.await(shut)),
          now: Effect.zipWith(RetentionWiring.stopTold, Deferred.isDone(shut), (told, done) => told || done),
        }
        yield* Effect.forkScoped(RetentionWiring.loop(settings, timing, retention, closing))
        if (options.retentionTrigger) {
          const pass = yield* RetentionWiring.passOf(settings, retention, closing)
          yield* ctx.rpc.register(RetentionWiring.TRIGGER, { pass: () => Effect.map(pass, (line) => ({ line: Option.getOrElse(line, () => "") })) }).pipe(Effect.orDie)
        }
      }

      // The fork's session search and read, narrowed (./recall.ts): present only while the host's sqlite_fts flag is on.
      yield* Recall.register(ctx, idOf, options.host, (sessionID) => ledger.removedAt(sessionID).pipe(Effect.orElseSucceed(() => Option.none<number>())))
      yield* Effect.forkScoped(Recall.tellCompacted(ctx, idOf))

      // Last in the system prompt, after the instructions, so a session's digest never moves what precedes it. A
      // compaction's summary request and a generate request (the host's goal check, cache warming) get it too: each
      // resends the conversation for the cache to read, and a system prompt one block short there reads only the
      // tools and the blocks before it.
      const withDigest = (event: { readonly sessionID: string; readonly system: Array<{ type: "text"; text: string }> }) =>
        memory.digest(event.sessionID).pipe(
          Effect.map((digest) => {
            if (digest !== "") event.system.push({ type: "text", text: digest })
          }),
          Effect.catch((failure) => Effect.logWarning("memory: no digest for the session", { sessionID: event.sessionID, failure: messageOf(failure) })),
        )
      yield* ctx.session.hook("context", withDigest)
      yield* ctx.session.hook("compaction", withDigest)
      yield* ctx.session.hook("generate", withDigest)
    }),
  })

export default make(live)
