// Sessions over the host's: each agy worker is a child session the host's
// subagent tool made (so the subagent rows and the kernel know it);
// the plugin reads its folder and title, and marks it as agy's.
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Equal, Layer, Option, Schema } from "effect"
import { HOLD_ENDED_KEY } from "@dotfiles/decider/child-hold"
import { NOTE_KEY, noteOf } from "@dotfiles/decider/child-note"
import { SessionFailed, SessionMessage, Sessions } from "../service.ts"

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
    note: Effect.fn("AcpSessions.note")(function* (sessionID: string, note: Option.Option<string>) {
      const session = yield* ctx.session.get({ sessionID: SessionID.make(sessionID) })
      const was = session.metadata ?? {}
      if (Equal.equals(noteOf(was), note)) return false
      const { [NOTE_KEY]: _dropped, ...rest } = was
      yield* ctx.session.update({ sessionID: SessionID.make(sessionID), metadata: Option.match(note, { onNone: () => rest, onSome: (line) => ({ ...rest, [NOTE_KEY]: line }) }) })
      return true
    }, (effect) => effect.pipe(Effect.tapCause((cause) => Effect.logWarning("acp-agent: the worker's note did not reach its session", cause)), Effect.orElseSucceed(() => false))),
    // The session's own messages, the host's context: what a turn reads to tell a task from its own background work's
    // reports. A host that does not answer leaves the prompt to decide.
    messages: Effect.fn("AcpSessions.messages")(function* (sessionID: string) {
      const read = yield* Effect.option(ctx.session.context({ sessionID: SessionID.make(sessionID) }))
      return Option.map(read, (messages) => messages.flatMap((message) => Option.toArray(Schema.decodeUnknownOption(SessionMessage)(message))))
    }),
    holdEnded: Effect.fn("AcpSessions.holdEnded")(function* (sessionID: string, at: number) {
      const session = yield* ctx.session.get({ sessionID: SessionID.make(sessionID) })
      yield* ctx.session.update({ sessionID: SessionID.make(sessionID), metadata: { ...session.metadata, [HOLD_ENDED_KEY]: at } })
    }, (effect) => effect.pipe(Effect.tapCause((cause) => Effect.logWarning("acp-agent: the end of the worker's hold did not reach its session", cause)), Effect.ignore)),
  }))
