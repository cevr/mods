// What became of the shell a lost cell waited on, over the host (registry.ts `Config.fate`).
//
// At a start the host makes a notice for each shell the restart ended that a call awaited, but not for every session, and
// only some of those notices start a turn: any other waits unread in the session's inbox. So what the letter says rests
// on what is there, never on the host's rule, nor on the notice having started the turn:
// - The host's notice of that shell is in the session, came to its inbox, or waits there unread as the host lists them
//   (`Standing.notices`): that notice tells the end, in the turn this letter is read in.
// - On a host that lists none, a turn starts after a server's start in a session that was idle, with no input this
//   plugin heard of: what the host admitted before this plugin listened started it, and that turn reads all of it, this
//   shell's notice with it.
// - A host that lists them lists no notice of this shell: none comes. After a restart it admits them all before it
//   resumes a turn, and after a reload of the plugins alone it tells no shell a call awaited. The last rule is then
//   taken at once, and the letter goes with the turn that starts. Said later, it would find this turn's prompt newer
//   than the loss, so it would start no turn (awaited.ts `isAwaited`) and the session would hear of its cell a prompt late.
// - On a host that lists none, a turn starts otherwise (a prompt started it, or the plugins alone were reloaded):
//   nothing is said yet. The letter waits out the time the host has (`NOTICE_MS`).
// - No notice by then: the shell tool's `check`, which takes no end on itself, says the exit and the last output of a
//   shell the host still keeps. Of one it lost, only the output file is left, and the letter says no more than that this
//   found no end: a notice the host does not list may still tell it.
// - The words follow the types the host gives, never its notice's text: a notice after which none comes
//   (`endFollows: false`) is not said to tell the end of a command it calls running, and a shell no notice names is said
//   to have ended only once nothing of its process group is left. A host that types neither is told of as before.
// - The shell still runs as a turn starts. A notice that is there already is named as above. Else, with the plugins alone
//   reloaded, the letter goes in that turn, names the shell and says that it runs: the host tells its end to nobody.
//   Under a next server that keeps the shell (a planned restart hands its daemon over) nothing is said yet: its end is an
//   event of its own, whose turn takes the letter. One that has no such shell will tell no end, and the letter goes in
//   the turn that starts, whether the host lists its notices or not: the shell still ran, and no record of its end
//   exists yet.
import { Agent, type Plugin, Tool } from "@opencode/plugin/effect"
import { Array as Arr, Effect, Option, Schema, Struct } from "effect"
import { SHELL } from "../ends.ts"
import { type Process, ShellFate } from "../handle.ts"
import type { Asked, Left } from "../registry.ts"
import type { ReadStanding } from "./awaited.ts"
import { type Inboxes, noticeOf } from "./inbox.ts"

export const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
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

/** What the host's notice of `shell` among the messages says of it; none without one. */
const toldIn = (messages: ReadonlyArray<Read>, shell: string): Option.Option<ShellFate> =>
  Option.map(Arr.findLast(messages, ({ metadata }) => Option.filter(noticeOf(metadata), (notice) => notice.shell === shell)), ({ fate }) => fate)

/** Whether the host's notice of `shell` is among the messages. */
export const isTold = (messages: ReadonlyArray<Read>, shell: string): boolean => Option.isSome(toldIn(messages, shell))

/** Whether the session's last turn ended: its idle mark is newer than every assistant message. A turn a restart cut left none. */
export const wasIdle = (messages: ReadonlyArray<Read>): boolean =>
  Option.exists(Arr.findLast(messages, ({ type }) => type === "assistant" || type === "idle"), ({ type }) => type === "idle")

/** What the host shows of a session as a shell's fate is asked. */
interface Shown {
  readonly messages: ReadonlyArray<Read>
  /** The shell's notice came to the inbox while this plugin listened. */
  readonly heard: boolean
  /** The shells whose notices wait unread in the inbox; none on a host that lists none. */
  readonly listed: Option.Option<ReadonlyArray<string>>
  /** A turn starts after a server's start, with no input this plugin heard of. */
  readonly started: boolean
}

/** Whether the host's own notice of `shell` tells its end, in the turn this session reads its letter in. */
export const isNoticed = (shell: string, { messages, heard, listed, started }: Shown): boolean =>
  heard || isTold(messages, shell) || Option.match(listed, { onNone: () => started && wasIdle(messages), onSome: (shells) => shells.includes(shell) })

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

/** What `check` shows of a shell the host still runs; none once it ended, or for an answer that is no handle. */
export const runningOf = <A>(output: A, shell: string): Option.Option<ShellFate> =>
  Option.map(Option.filter(decodeChecked(output), ({ state }) => state === "running"), (seen) => ShellFate.cases.Running.make({ shell, output: lastOf(seen.output) }))

const STATES = { gone: "cancelled", unknown: "unknown" } as const

/** The host, as much as this reads of it. */
export interface Host {
  readonly session: Pick<Plugin.Context["session"], "context">
  readonly tool: Pick<Plugin.Context["tool"], "list">
}

export const make = (ctx: Host, inboxes: Inboxes, awaited: ReadStanding, tail: (file: string, bytes: number) => Effect.Effect<string>) => {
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
      const { output } = yield* found.value.execute({ action: "check", id: shell, lines: LINES }, context)
      return Option.orElse(endedOf(output), () => runningOf(output, shell))
    }).pipe(Effect.catchCause(() => Effect.succeed(Option.none<ShellFate>())))

  return (session: string, shell: Process, asked: Asked, runs: boolean, left: Effect.Effect<Left>): Effect.Effect<Option.Option<ShellFate>> =>
    Effect.gen(function* () {
      const messages: ReadonlyArray<Read> = yield* ctx.session.context({ sessionID: SessionID.make(session) }).pipe(Effect.catchCause(() => Effect.succeed([])))
      const standing = yield* awaited(session)
      const listed = Option.flatMap(standing, ({ notices }) => Option.fromUndefinedOr(notices))
      const commands = Option.flatMap(standing, (says) => Option.fromUndefinedOr(says.commands))
      const noticed = isNoticed(shell.shell, {
        messages,
        heard: inboxes.noticed.has(shell.shell),
        listed,
        started: asked === "restarted" && !inboxes.has(session),
      })
      if (noticed) {
        // The notice itself first: in the inbox's list one that says nothing of a later end reads as one that rules it out.
        const said = Option.orElse(toldIn(messages, shell.shell), () => Option.fromUndefinedOr(inboxes.noticed.get(shell.shell)))
        const waits = Option.flatMap(commands, Arr.findFirst(({ shellID }) => shellID === shell.shell))
        return Option.orElse(said, () => Option.some(ShellFate.cases.Noticed.make(Option.match(waits, { onNone: () => ({}), onSome: Struct.pick(["state", "endFollows"]) }))))
      }
      const checked = yield* check(session, shell.shell)
      const output = Effect.map(Option.match(Option.fromUndefinedOr(shell.file), { onNone: () => Effect.succeed(""), onSome: (file) => tail(file, TAIL_BYTES) }), lastOf)
      if (runs && Option.exists(checked, ShellFate.guards.Running)) return Option.filter(checked, () => asked === "starting")
      if (runs && Option.isNone(checked)) return Option.some(ShellFate.cases.Running.make({ output: yield* output }))
      if (asked !== "later" && Option.isNone(listed)) return Option.none()
      const ended = Option.filter(checked, ShellFate.guards.Ended)
      if (Option.isSome(ended)) return ended
      // A host that types what it says of a command has a letter that says no more than is known of one it tells nothing of.
      if (Option.isNone(commands)) return Option.some(ShellFate.cases.Unknown.make({ output: yield* output }))
      const found = yield* left
      if (found === "running") return Option.some(ShellFate.cases.Running.make({ output: yield* output }))
      return Option.some(ShellFate.cases.Unknown.make({ state: STATES[found], output: yield* output }))
    })
}
