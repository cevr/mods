// The Sabbath mod over OpenCode's plugin context: sessions, a turn's interruption and continuation, the wakes' notify
// path (the WAKES RPC's set with mode "notify": no turn starts), and the plugin's durable storage.
import type { Plugin } from "@opencode/plugin/effect"
import type { Info as SessionInfo, ListCursor } from "@opencode/schema/session"
import { DateTime, Effect, Layer, Option, Schema } from "effect"
import { WAKES, Armed } from "@dotfiles/opencode-wake/wake"
import { SabbathHost, type SessionView } from "../service.ts"

const PAGE = 200
const SCAN_PAGE = 200

/** What one notice asks the wakes for: a notify mode alarm due now, its note the notice's words. */
export const wakeNotifyAsk = (sessionID: string, text: string) => ({
  sessionID,
  wake: { mode: "notify" as const, afterSeconds: 0, note: text },
})

const decodeArmed = Schema.decodeUnknownOption(Armed)
// At run time a plugin reaches only `effect` and `@opencode/plugin`; the host's session id is branded here, as the
// other mods' host files do, and `@opencode/schema` is imported for types only.
const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))

const viewOf = (session: SessionInfo): SessionView => ({
  id: session.id,
  parentID: Option.getOrUndefined(Option.fromUndefinedOr(session.parentID)),
  outcome: Option.getOrUndefined(Option.fromUndefinedOr(session.outcome)),
  archived: Option.isSome(Option.fromUndefinedOr(session.time.archived)),
  time: {
    created: DateTime.toEpochMillis(session.time.created),
    updated: DateTime.toEpochMillis(session.time.updated),
    busy: Option.getOrUndefined(Option.map(Option.fromUndefinedOr(session.time.busy), (at) => DateTime.toEpochMillis(at))),
    idle: Option.getOrUndefined(Option.map(Option.fromUndefinedOr(session.time.idle), (at) => DateTime.toEpochMillis(at))),
  },
})

const log = (message: string, cause?: unknown) =>
  Option.match(Option.fromUndefinedOr(cause), {
    onNone: () => Effect.logInfo(message),
    onSome: (found) => Effect.logWarning(message, { cause: String(found) }),
  })

const PAGE_BASE = { order: "desc" as const, limit: PAGE }

/** The live host over the plugin's context. */
export const layer = (ctx: Plugin.Context): Layer.Layer<SabbathHost> =>
  Layer.succeed(
    SabbathHost,
    SabbathHost.of({
      sessions: Effect.gen(function* () {
        const all: Array<SessionView> = []
        let cursor: Option.Option<ListCursor> = Option.none()
        for (let page = 0; page < 1000; page++) {
          const listed = yield* Option.match(cursor, {
            onNone: () => ctx.session.list(PAGE_BASE),
            onSome: (value) => ctx.session.list({ ...PAGE_BASE, cursor: value }),
          })
          for (const session of listed.data) all.push(viewOf(session))
          const next = Option.fromNullishOr(listed.cursor.next)
          if (Option.isNone(next)) break
          cursor = next
        }
        return all
      }).pipe(Effect.catchCause((cause) => Effect.as(log("sabbath: sessions could not be listed", cause), []))),
      interrupt: (sessionID) =>
        ctx.session
          .interrupt({ sessionID: SessionID.make(sessionID), resume: false })
          .pipe(
            Effect.map((answer) => answer.interrupted),
            Effect.tap((interrupted) => {
              if (interrupted) return log(`sabbath: interrupted ${sessionID}'s running turn for the Sabbath`)
              return Effect.void
            }),
            Effect.catchCause((cause) => Effect.as(log(`sabbath: ${sessionID}'s turn could not be interrupted`, cause), false)),
          ),
      resume: (sessionID, text, metadata) =>
        ctx.session
          .synthetic({
            sessionID: SessionID.make(sessionID),
            text,
            description: "The Sabbath has ended; continue the turn it interrupted",
            metadata: { ...metadata },
            delivery: "steer",
            resume: true,
          })
          .pipe(
            Effect.as(true),
            Effect.catchCause((cause) => Effect.as(log(`sabbath: ${sessionID}'s interrupted turn could not be continued`, cause), false)),
          ),
      notify: (sessionID, text) =>
        ctx
          .rpc(WAKES)
          .set(wakeNotifyAsk(sessionID, text))
          .pipe(
            Effect.map((armed) => Option.exists(decodeArmed(armed), (value) => value.outcome === "set")),
            Effect.tap((armed) => {
              if (armed) return log(`sabbath: notice armed for ${sessionID} through the wakes' notify mode`)
              return log(`sabbath: notice armed for ${sessionID} was refused`)
            }),
            Effect.catchCause((cause) => Effect.as(log(`sabbath: notice for ${sessionID} could not be armed`, cause), false)),
          ),
      storage: {
        get: (key) => ctx.storage.get(key).pipe(Effect.map((value) => Option.fromUndefinedOr(value))),
        set: (key, value) => ctx.storage.set(key, value),
        remove: (key) => ctx.storage.remove(key),
        scan: (prefix) =>
          Effect.gen(function* () {
            const rows: Array<{ readonly key: string; readonly value: Schema.Json }> = []
            let after: Option.Option<string> = Option.none()
            for (let page = 0; page < 1000; page++) {
              const listed = yield* Option.match(after, {
                onNone: () => ctx.storage.scan({ prefix, limit: SCAN_PAGE }),
                onSome: (value) => ctx.storage.scan({ prefix, limit: SCAN_PAGE, after: value }),
              })
              for (const row of listed.entries) rows.push({ key: row.key, value: row.value })
              const next = Option.fromUndefinedOr(listed.next)
              if (Option.isNone(next)) break
              if (Option.isSome(after) && after.value === next.value) break
              after = next
            }
            return rows
          }),
      },
    }),
  )
