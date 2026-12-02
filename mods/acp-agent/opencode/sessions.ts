// Sessions over the host's: each agy worker is a child session the host's
// subagent tool made (so the subagent rows, the kernel and the guard know it);
// the plugin reads its folder and title, and marks it as agy's.
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Layer, Option, Schema } from "effect"
import { SessionFailed, Sessions } from "../service.ts"

const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))

export const layer = (ctx: Plugin.Context) =>
  Layer.succeed(Sessions, Sessions.of({
    info: Effect.fn("AcpSessions.info")(function* (sessionID: string) {
      const session = yield* ctx.session.get({ sessionID: SessionID.make(sessionID) }).pipe(
        Effect.mapError(() => new SessionFailed({ message: `Session not found: ${sessionID}` })),
      )
      return { directory: session.location.directory, title: Option.getOrElse(Option.fromUndefinedOr(session.title), () => "agy worker") }
    }),
    // The session's other metadata stays: an update replaces it whole.
    runsOn: Effect.fn("AcpSessions.runsOn")(function* (sessionID: string, model: Option.Option<string>) {
      const session = yield* ctx.session.get({ sessionID: SessionID.make(sessionID) })
      const was = session.metadata ?? {}
      const now = { ...was, agy: true, ...Option.match(model, { onNone: () => ({}), onSome: (agyModel) => ({ agyModel }) }) }
      if (was.agy === now.agy && was.agyModel === now.agyModel) return
      yield* ctx.session.update({ sessionID: SessionID.make(sessionID), metadata: now })
    }, (effect) => effect.pipe(Effect.tapCause((cause) => Effect.logWarning("acp-agent: the worker's model did not reach its session", cause)), Effect.ignore)),
  }))
