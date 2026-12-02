// Sessions over the host's: each agy worker is a child session of its
// parent's (so the subagent rows, the kernel and the guard know it), made in
// the lane it works in; its result reaches the parent as the host's own
// subagent results do, a `<background-result kind="subagent">` steered in.
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Layer, Option, Schema } from "effect"
import { type Delivery, SessionFailed, Sessions } from "../service.ts"

const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const AbsolutePath = Schema.String.pipe(Schema.brand("AbsolutePath"))

/** The letter a finished worker sends its parent, in the host's background-result form. */
export const letterOf = (delivery: Delivery): string =>
  [
    `<background-result kind="subagent" sessionID="${delivery.child}" state="${delivery.state}" description="${delivery.description}">`,
    Option.getOrElse(Option.liftPredicate(delivery.text, (text: string) => text !== ""), () => "(no text)"),
    "</background-result>",
  ].join("\n")

export const layer = (ctx: Plugin.Context) =>
  Layer.succeed(Sessions, Sessions.of({
    child: Effect.fn("AcpSessions.child")(function* (parent: string, title: string, directory: Option.Option<string>) {
      const parentSession = yield* ctx.session.get({ sessionID: SessionID.make(parent) }).pipe(
        Effect.mapError(() => new SessionFailed({ message: `Parent session not found: ${parent}` })),
      )
      const where = Option.getOrElse(directory, () => parentSession.location.directory)
      const created = yield* ctx.session
        .create({ parentID: SessionID.make(parent), title, location: { directory: AbsolutePath.make(where) }, metadata: { agy: true } })
        .pipe(Effect.mapError((error) => new SessionFailed({ message: `The worker's session could not be made: ${String(error)}` })))
      return { sessionID: created.id, directory: where }
    }),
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
    deliver: Effect.fn("AcpSessions.deliver")(function* (delivery: Delivery) {
      yield* ctx.session
        .synthetic({
          sessionID: SessionID.make(delivery.parent),
          description: delivery.description,
          text: letterOf(delivery),
          metadata: { source: "subagent", childID: delivery.child, agent: "agy", state: delivery.state },
        })
        .pipe(Effect.tapCause((cause) => Effect.logWarning("acp-agent: the worker's result did not reach its parent", cause)), Effect.ignore)
    }),
  }))
