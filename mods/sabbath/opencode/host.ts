// The Sabbath mod over OpenCode's plugin context: sessions, a turn's interruption and continuation, the wakes' notify
// path (the WAKES RPC's set with mode "notify": no turn starts), and the plugin's durable storage.
import type { Plugin } from "@opencode/plugin/effect"
import { DateTime, Effect, Layer, Schema } from "effect"
import { WAKES } from "@dotfiles/opencode-wake/wake"
import { SabbathHost, type SessionView } from "../service.ts"

const PAGE = 200
const SCAN_PAGE = 200

/** What one notice asks the wakes for: a notify mode alarm due now, its note the notice's words. */
export const wakeNotifyAsk = (sessionID: string, text: string) => ({
  sessionID,
  wake: { mode: "notify" as const, afterSeconds: 0, note: text },
})

const millis = (value: unknown): number | undefined => {
  if (DateTime.isDateTime(value)) return DateTime.toEpochMillis(value)
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string") {
    const at = Date.parse(value)
    return Number.isFinite(at) ? at : undefined
  }
  return undefined
}

const viewOf = (session: {
  readonly id: unknown
  readonly parentID?: unknown
  readonly outcome?: unknown
  readonly time?: {
    readonly created?: unknown
    readonly updated?: unknown
    readonly busy?: unknown
    readonly idle?: unknown
    readonly archived?: unknown
  }
}): SessionView => ({
  id: String(session.id),
  ...(session.parentID === undefined || session.parentID === null ? {} : { parentID: String(session.parentID) }),
  ...(session.outcome === "succeeded" || session.outcome === "failed" || session.outcome === "interrupted" ? { outcome: session.outcome } : {}),
  ...(session.time?.archived === undefined ? {} : { archived: true }),
  time: {
    created: millis(session.time?.created) ?? 0,
    updated: millis(session.time?.updated) ?? 0,
    ...(millis(session.time?.busy) === undefined ? {} : { busy: millis(session.time?.busy) }),
    ...(millis(session.time?.idle) === undefined ? {} : { idle: millis(session.time?.idle) }),
  },
})

const log = (message: string, cause?: unknown) =>
  cause === undefined ? Effect.logInfo(message) : Effect.logWarning(message, { cause: String(cause) })

/** The live host over the plugin's context. */
export const layer = (ctx: Plugin.Context): Layer.Layer<SabbathHost> =>
  Layer.succeed(
    SabbathHost,
    SabbathHost.of({
      sessions: Effect.gen(function* () {
        const all: Array<SessionView> = []
        let cursor: string | undefined
        for (let page = 0; page < 1000; page++) {
          const listed = yield* ctx.session.list({
            order: "desc",
            limit: PAGE,
            ...(cursor === undefined ? {} : { cursor: cursor as never }),
          })
          for (const session of listed.data) all.push(viewOf(session))
          const next = listed.cursor.next
          if (next === undefined || next === null) break
          cursor = String(next)
        }
        return all
      }).pipe(Effect.catchCause((cause) => Effect.as(log("sabbath: sessions could not be listed", cause), []))),
      interrupt: (sessionID) =>
        ctx.session
          .interrupt({ sessionID: sessionID as never, resume: false })
          .pipe(
            Effect.map((answer) => answer.interrupted),
            Effect.tap((interrupted) =>
              interrupted ? log(`sabbath: interrupted ${sessionID}'s running turn for the Sabbath`) : Effect.void,
            ),
            Effect.catchCause((cause) => Effect.as(log(`sabbath: ${sessionID}'s turn could not be interrupted`, cause), false)),
          ),
      resume: (sessionID, text, metadata) =>
        ctx.session
          .synthetic({
            sessionID: sessionID as never,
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
            Effect.map((armed) => (typeof armed === "object" && armed !== null && (armed as { outcome?: unknown }).outcome === "set" ? true : false)),
            Effect.tap((armed) =>
              armed ? log(`sabbath: notice armed for ${sessionID} through the wakes' notify mode`) : log(`sabbath: notice armed for ${sessionID} was refused`),
            ),
            Effect.catchCause((cause) => Effect.as(log(`sabbath: notice for ${sessionID} could not be armed`, cause), false)),
          ),
      storage: {
        get: (key) => Effect.flatMap(ctx.storage.get(key), (value) => Effect.succeed(value as unknown)),
        set: (key, value) => ctx.storage.set(key, value as Schema.Json),
        remove: (key) => ctx.storage.remove(key),
        scan: (prefix) =>
          Effect.gen(function* () {
            const rows: Array<{ readonly key: string; readonly value?: unknown }> = []
            let after: string | undefined
            for (let page = 0; page < 1000; page++) {
              const listed = yield* ctx.storage.scan({
                prefix,
                limit: SCAN_PAGE,
                ...(after === undefined ? {} : { after }),
              })
              for (const row of listed.entries) rows.push({ key: row.key, value: row.value })
              const next = listed.next
              if (next === undefined || next === null || next === after) break
              after = String(next)
            }
            return rows
          }),
      },
    }),
  )
