// Sessions over the host's: each agy worker is a child session the host's
// subagent tool made (so the subagent rows and the kernel know it);
// the plugin reads its folder and title, and marks it as agy's.
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Equal, Layer, Option, Predicate, Schema, Semaphore } from "effect"
import { PLACED_KEY, WORKER_PLACE, WorkspaceAnswer } from "../../kernel/worker/place.ts"
import { HOLD_ENDED_KEY } from "@dotfiles/decider/child-hold"
import { NOTE_KEY, noteOf } from "@dotfiles/decider/child-note"
import { LETTER_SOURCE } from "@dotfiles/opencode-wake/handle"
import { SessionFailed, SessionMessage, Sessions } from "../service.ts"

const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const decodeWorkspace = Schema.decodeUnknownEffect(WorkspaceAnswer)

/**
 * A host message, as far as a turn reads it: its kind, the words it carries (a user's task, a notice) and, for a reply,
 * the parts it wrote and how its step finished (none while it runs; "error" when it failed or a restart cut it).
 */
type HostMessage = {
  readonly type: string
  readonly text?: string
  readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>
  readonly finish?: string
  /** The host's notice metadata: `notice` names a host notice's kind (the restart notice's is RESTART_NOTICE), `source` the mod that wrote it. */
  readonly metadata?: { readonly notice?: unknown; readonly source?: unknown }
}

const decodeNotice = Schema.decodeUnknownOption(Schema.String)

/**
 * One host message as a turn reads it: its kind, and the words it carries. An assistant's are its text parts (its own
 * reply, which the session keeps through a restart) and its finish, when its step ended; any other's are the text the
 * message itself holds, a host notice's kind, and whether it is the handle registry's letter.
 */
const saidOf = (message: HostMessage): SessionMessage => {
  if (message.type === "assistant") {
    const text = (message.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n")
    return Option.match(Option.fromUndefinedOr(message.finish), { onNone: () => ({ type: message.type, text }), onSome: (finish) => ({ type: message.type, text, finish }) })
  }
  const said = Option.match(Option.fromUndefinedOr(message.text), { onNone: () => ({ type: message.type }), onSome: (text) => ({ type: message.type, text }) })
  // A host notice's kind (its metadata's `notice`), which tells the host's restart notice from any other.
  const noticed = Option.match(decodeNotice(message.metadata?.notice), { onNone: () => said, onSome: (notice) => ({ ...said, notice }) })
  return Option.match(Option.liftPredicate(message.metadata?.source, (source) => source === LETTER_SOURCE), { onNone: () => noticed, onSome: () => ({ ...noticed, ended: true }) })
}

export const layer = (ctx: Plugin.Context) => {
  /**
   * One writer of a session's metadata at a time. The host's update replaces the document whole, so two writers that
   * both read the old one lose each other's fields, and the same note written twice is logged twice: a start's admit
   * and its first turn's claim both set the unpaced line, and under load the server logged it twice.
   */
  const writing = new Map<string, Semaphore.Semaphore>()
  const alone = <A, E, R>(sessionID: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Option.match(Option.fromUndefinedOr(writing.get(sessionID)), {
      onNone: () => {
        const made = Semaphore.makeUnsafe(1)
        writing.set(sessionID, made)
        return made.withPermits(1)(effect)
      },
      onSome: (had) => had.withPermits(1)(effect),
    })
  // The session's other metadata stays: an update replaces it whole.
  const runsOn = Effect.fn("AcpSessions.runsOn")(function* (sessionID: string, model: Option.Option<string>) {
    const session = yield* ctx.session.get({ sessionID: SessionID.make(sessionID) })
    const was: NonNullable<typeof session.metadata> = Option.getOrElse(Option.fromUndefinedOr(session.metadata), () => ({}))
    const now = { ...was, agy: true, ...Option.match(model, { onNone: () => ({}), onSome: (agyModel) => ({ agyModel }) }) }
    if (was.agy === now.agy && was.agyModel === now.agyModel) return
    yield* ctx.session.update({ sessionID: SessionID.make(sessionID), metadata: now })
  }, (effect) => effect.pipe(Effect.tapCause((cause) => Effect.logWarning("acp-agent: the worker's model did not reach its session", cause)), Effect.ignore))
  const note = Effect.fn("AcpSessions.note")(function* (sessionID: string, line: Option.Option<string>) {
    const session = yield* ctx.session.get({ sessionID: SessionID.make(sessionID) })
    const was: NonNullable<typeof session.metadata> = Option.getOrElse(Option.fromUndefinedOr(session.metadata), () => ({}))
    if (Equal.equals(noteOf(was), line)) return false
    const { [NOTE_KEY]: _dropped, ...rest } = was
    yield* ctx.session.update({ sessionID: SessionID.make(sessionID), metadata: Option.match(line, { onNone: () => rest, onSome: (text) => ({ ...rest, [NOTE_KEY]: text }) }) })
    return true
  }, (effect) => effect.pipe(Effect.tapCause((cause) => Effect.logWarning("acp-agent: the worker's note did not reach its session", cause)), Effect.orElseSucceed(() => false)))
  const holdEnded = Effect.fn("AcpSessions.holdEnded")(function* (sessionID: string, at: number) {
    const session = yield* ctx.session.get({ sessionID: SessionID.make(sessionID) })
    yield* ctx.session.update({ sessionID: SessionID.make(sessionID), metadata: { ...session.metadata, [HOLD_ENDED_KEY]: at } })
  }, (effect) => effect.pipe(Effect.tapCause((cause) => Effect.logWarning("acp-agent: the end of the worker's hold did not reach its session", cause)), Effect.ignore))
  return Layer.succeed(Sessions, Sessions.of({
    info: Effect.fn("AcpSessions.info")(function* (sessionID: string) {
      const session = yield* ctx.session.get({ sessionID: SessionID.make(sessionID) }).pipe(
        Effect.mapError(() => new SessionFailed({ message: `Session not found: ${sessionID}` })),
      )
      return { directory: session.location.directory, title: Option.getOrElse(Option.fromUndefinedOr(session.title), () => "agy worker") }
    }),
    // A boxed worker's workspace, as the placer (cmd/box) reads it in its box; only a session marked placed asks it.
    placed: Effect.fn("AcpSessions.placed")(function* (sessionID: string) {
      const session = yield* ctx.session.get({ sessionID: SessionID.make(sessionID) }).pipe(Effect.mapError(() => new SessionFailed({ message: `Session not found: ${sessionID}` })))
      if (!Predicate.hasProperty(Option.getOrElse(Option.fromUndefinedOr(session.metadata), () => ({})), PLACED_KEY)) return Option.none<string>()
      const answer = yield* Effect.suspend(() => ctx.rpc(WORKER_PLACE).workspace({ sessionID })).pipe(
        Effect.flatMap(decodeWorkspace),
        Effect.mapError(() => new SessionFailed({ message: "box: this worker runs in its box, and the box plugin did not say where its workspace is; agy never starts on the home host" })),
      )
      const refused = Option.fromUndefinedOr(answer.refused)
      if (Option.isSome(refused)) return yield* new SessionFailed({ message: refused.value })
      return yield* Option.match(Option.fromUndefinedOr(answer.workspace), {
        onNone: () => Effect.fail(new SessionFailed({ message: "box: this worker runs in its box, and its box has no workspace yet" })),
        onSome: (workspace) => Effect.succeed(Option.some(workspace)),
      })
    }),
    runsOn: (sessionID, model) => alone(sessionID, runsOn(sessionID, model)),
    note: (sessionID, line) => alone(sessionID, note(sessionID, line)),
    // The session's own messages, the host's context: what a turn reads to tell a task from its own background work's
    // reports, and the reply a restart kept. A host that does not answer leaves the prompt to decide.
    messages: Effect.fn("AcpSessions.messages")(function* (sessionID: string) {
      const read = yield* Effect.option(ctx.session.context({ sessionID: SessionID.make(sessionID) }))
      return Option.map(read, (messages) => messages.map(saidOf))
    }),
    holdEnded: (sessionID, at) => alone(sessionID, holdEnded(sessionID, at)),
  }))
}