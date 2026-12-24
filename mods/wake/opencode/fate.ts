// What became of the shell a lost cell waited on, over the host (registry.ts `Config.fate`).
//
// At a start the host tells the end of a shell a call awaited only to a session that was idle when its server went, or
// whose newest message is that call's. A turn that went on past the cell, or a subagent's turn held for its cell
// (held.ts), counts as running with another message newest, so the host drops the shell and tells nothing. So what the
// letter says rests on what is there, never on the host's rule alone:
// - The host's notice of that shell is in the session, or came to its inbox: that notice tells the end.
// - A turn starts after a server's start in a session that was idle, with no input this plugin heard of: the notice
//   started it. The host admitted it before this plugin listened, and it is in no message until the turn reads it.
// - A turn starts otherwise (another shell's notice or a prompt started it, or the plugins alone were reloaded, after
//   which the host tells no shell a call awaited): nothing is said yet. The letter waits out the time the host has (`NOTICE_MS`).
// - No notice by then: the shell tool's `check`, which takes no end on itself, says the exit and the last output of a
//   shell the host still keeps. Of one it lost, only the output file is left.
import { Agent, type Plugin, Tool } from "@opencode/plugin/effect"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { SHELL } from "../ends.ts"
import { type Process, ShellFate } from "../handle.ts"
import type { Asked } from "../registry.ts"
import type { Inboxes } from "./inbox.ts"

const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const MessageID = Schema.String.check(Schema.isStartingWith("msg_")).pipe(Schema.brand("Session.Message.ID"))

/** The last output a letter carries: this many lines, at most this many characters. */
const LINES = 10
const CHARS = 1_000
const TAIL_BYTES = 4_096

/** A message of the session's context, as much as this reads. */
interface Read {
  readonly type: string
  readonly metadata?: unknown
}

const decodeNotice = Schema.is(Schema.Struct({ source: Schema.Literal(SHELL), shellID: Schema.String }))

/** Whether the host's notice of `shell` is among the messages. */
export const isTold = (messages: ReadonlyArray<Read>, shell: string): boolean =>
  messages.some(({ metadata }) => decodeNotice(metadata) && metadata.shellID === shell)

/** Whether the session's last turn ended: its idle mark is newer than every assistant message. A turn a restart cut left none. */
export const wasIdle = (messages: ReadonlyArray<Read>): boolean =>
  Option.exists(Arr.findLast(messages, ({ type }) => type === "assistant" || type === "idle"), ({ type }) => type === "idle")

/** The last lines of `text`. */
export const lastOf = (text: string): string => text.trimEnd().split("\n").slice(-LINES).join("\n").slice(-CHARS)

/** A shell's handle as `check` answers it. */
const Checked = Schema.Struct({ state: Schema.String, exitCode: Schema.optionalKey(Schema.Number), signal: Schema.optionalKey(Schema.String), output: Schema.String })
const decodeChecked = Schema.decodeUnknownOption(Checked)

/** The end `check` shows; none while the shell runs, or for an answer that is no handle. */
export const endedOf = <A>(output: A): Option.Option<ShellFate> =>
  Option.map(Option.filter(decodeChecked(output), ({ state }) => state !== "running"), (seen) =>
    ShellFate.cases.Ended.make({
      ...Option.match(Option.fromUndefinedOr(seen.exitCode), { onNone: () => ({}), onSome: (exit) => ({ exit }) }),
      ...Option.match(Option.fromUndefinedOr(seen.signal), { onNone: () => ({}), onSome: (signal) => ({ signal }) }),
      output: lastOf(seen.output),
    }),
  )

export const make = (ctx: Plugin.Context, inboxes: Inboxes, tail: (file: string, bytes: number) => Effect.Effect<string>) => {
  type Context = Parameters<Effect.Success<ReturnType<typeof ctx.tool.list>>[number]["execute"]>[1]

  const check = (session: string, shell: string) =>
    Effect.gen(function* () {
      const tools = yield* ctx.tool.list()
      const found = Option.fromUndefinedOr(tools.find((tool) => tool.id === SHELL))
      if (Option.isNone(found)) return Option.none<ShellFate>()
      // No call of the model's: `check` reads the session alone.
      const context: Context = {
        sessionID: SessionID.make(session),
        agent: Agent.ID.make("wake"),
        messageID: MessageID.make("msg_wake_fate"),
        id: Tool.CallID.make(`call_wake_${shell}`),
        progress: () => Effect.void,
        tool: { call: (name) => Effect.fail(new Tool.Error({ message: `wake: a shell's check cannot call ${name}` })) },
      }
      return endedOf((yield* found.value.execute({ action: "check", id: shell, lines: LINES }, context)).output)
    }).pipe(Effect.catchCause(() => Effect.succeed(Option.none<ShellFate>())))

  return (session: string, shell: Process, asked: Asked): Effect.Effect<Option.Option<ShellFate>> =>
    Effect.gen(function* () {
      const messages: ReadonlyArray<Read> = yield* ctx.session.context({ sessionID: SessionID.make(session) }).pipe(Effect.catchCause(() => Effect.succeed([])))
      if (inboxes.noticed.has(shell.shell) || isTold(messages, shell.shell) || (asked === "restarted" && !inboxes.has(session) && wasIdle(messages))) return Option.some(ShellFate.cases.Noticed.make({}))
      if (asked !== "later") return Option.none()
      const ended = yield* check(session, shell.shell)
      if (Option.isSome(ended)) return ended
      const output = yield* Option.match(Option.fromUndefinedOr(shell.file), { onNone: () => Effect.succeed(""), onSome: (file) => tail(file, TAIL_BYTES) })
      return Option.some(ShellFate.cases.Unknown.make({ output: lastOf(output) }))
    })
}
