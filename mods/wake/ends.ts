// An end no request read. A call may take a background shell's end on itself (its `wait` that saw it, its `kill`), so
// the host sends no notice; the turn's next request then reads it in the call's answer. A turn a second look ended
// (`turnEnds: true`, mods/kernel/second-look.ts) has no next request: such an end would tell nobody, and the session
// would sit idle on a shell that is gone. Each such call's result carries the end as a record (`shell.end`), a cell's
// among its kernel call's (mods/kernel/operations.ts `records`), and at the turn's end the wakes tell what is left
// untold (`untold`), once. The rules are checked over every order of steps in ./ShellEnd.tla.
import { Array as Arr, Match, Option, Schema } from "effect"
import type { Letter } from "./message.ts"

/** The shell tool's name in the registry. */
export const SHELL = "shell"

/** The record's tag. No `v`: it is no record of the orchestrate log, whose folds pass it over. */
const TAG = "shell.end"

/** A shell's end as the call that took it answers it. */
export const ShellEnd = Schema.Struct({
  t: Schema.Literal(TAG),
  id: Schema.String,
  state: Schema.String,
  exitCode: Schema.optionalKey(Schema.Number),
})
export type ShellEnd = typeof ShellEnd.Type

/** The shell call that may take an end on itself: a `wait` on a shell or its `kill` (the fork's tool/plugin/shell.ts `act`). */
const Claiming = Schema.Struct({ action: Schema.Literals(["wait", "kill"]), id: Schema.String })
const decodeClaiming = Schema.decodeUnknownOption(Claiming)

/** The shell a call may take the end of; none for any other call. */
export const claimOf = <A>(tool: string, input: A): Option.Option<string> =>
  Option.map(Option.filter(decodeClaiming(input), () => tool === SHELL), (call) => call.id)

/** A shell's handle, as much as its end reads. */
const Handle = Schema.Struct({ id: Schema.String, state: Schema.String, exitCode: Schema.optionalKey(Schema.Number) })
const decodeHandle = Schema.decodeUnknownOption(Handle)

/** The end a handle shows; none while its shell runs. */
export const endOf = <A>(output: A): Option.Option<ShellEnd> =>
  Option.map(Option.filter(decodeHandle(output), (handle) => handle.state !== "running"), (handle): ShellEnd => ({ t: TAG, ...handle }))

/** A finished call's metadata, as much as this reads: whether it ended the turn, and the records it carries. */
const Finished = Schema.Struct({
  turnEnds: Schema.optionalKey(Schema.Unknown),
  record: Schema.optionalKey(Schema.Unknown),
  records: Schema.optionalKey(Schema.Array(Schema.Unknown)),
})
const decodeFinished = Schema.decodeUnknownOption(Finished)
const decodeEnd = Schema.decodeUnknownOption(ShellEnd)

/** The list of records a call's metadata carries. */
const recordsOf = <A>(metadata: A) => Option.getOrElse(Option.flatMap(decodeFinished(metadata), (read) => Option.fromUndefinedOr(read.records)), () => [])

/** `metadata` with `end` among its records. */
export const withEnd = <A extends object>(metadata: A, end: ShellEnd) => ({
  ...metadata,
  records: [...recordsOf(metadata), end],
})

/** A message of the session's context, as much as this reads. */
export interface Stored {
  readonly type: string
  readonly metadata?: unknown
  readonly content?: ReadonlyArray<{ readonly type: string; readonly state?: { readonly status: string; readonly metadata?: unknown } }>
}

/** What each finished call of a message says. */
const finishedOf = (message: Stored) =>
  Option.getOrElse(Option.fromUndefinedOr(message.content), () => []).flatMap((part) =>
    Option.toArray(
      Option.flatMap(Option.filter(Option.fromUndefinedOr(part.state), (state) => part.type === "tool" && state.status === "completed"), (state) => decodeFinished(state.metadata)),
    ),
  )

/** The ends a message's calls took. */
const endsIn = (message: Stored): ReadonlyArray<ShellEnd> =>
  finishedOf(message).flatMap((call) =>
    [...Option.toArray(Option.fromUndefinedOr(call.record)), ...Option.getOrElse(Option.fromUndefinedOr(call.records), () => [])].flatMap((record) => Option.toArray(decodeEnd(record))),
  )

/** A shell notice's metadata: the host's own, or one of a digest's results. */
const Notice = Schema.Struct({ source: Schema.Literal("shell"), shellID: Schema.String })
const Digest = Schema.Struct({ results: Schema.Array(Schema.Struct({ metadata: Schema.optionalKey(Schema.Unknown) })) })
const decodeNotice = Schema.decodeUnknownOption(Notice)
const decodeDigest = Schema.decodeUnknownOption(Digest)

/** The shells a synthetic message told the end of. */
const noticed = (message: Stored): ReadonlyArray<string> => {
  if (message.type !== "synthetic") return []
  const results = Option.match(decodeDigest(message.metadata), { onNone: () => [], onSome: (digest) => digest.results.map((result) => result.metadata) })
  return [message.metadata, ...results].flatMap((metadata) => Option.toArray(Option.map(decodeNotice(metadata), (notice) => notice.shellID)))
}

/**
 * The ends no request read, of a session whose turn just ended with `messages` in its context: those the last step's
 * calls took, when one of the calls ended the turn (else a request came after them), less the ones an earlier step's
 * call or a notice already told. One per shell.
 */
export const untold = (messages: ReadonlyArray<Stored>): ReadonlyArray<ShellEnd> =>
  Option.match(Arr.findLastIndex(messages, (message) => message.type === "assistant"), {
    onNone: () => [],
    onSome: (at) => {
      const last = messages.slice(at, at + 1)
      if (!last.flatMap(finishedOf).some((call) => call.turnEnds === true)) return []
      const told = new Set([...messages.slice(0, at).flatMap(endsIn).map((end) => end.id), ...messages.flatMap(noticed)])
      return Arr.dedupeWith(
        last.flatMap(endsIn).filter((end) => !told.has(end.id)),
        (left, right) => left.id === right.id,
      )
    },
  })

/** How a shell ended, in the host's words for its handle and its notice's state. */
const wordsOf = (end: ShellEnd) =>
  Match.value(end).pipe(
    Match.when({ state: "exited", exitCode: 0 }, () => ({ words: "exited 0", state: "completed" })),
    Match.when({ state: "exited" }, ({ exitCode }) => ({ words: `exited ${Option.getOrElse(Option.fromUndefinedOr(exitCode), () => "?")}`, state: "error" })),
    Match.orElse(({ state }) => ({ words: state, state: "cancelled" })),
  )

/** The one letter of an untold end: a shell's notice, as the host's own reads. */
export const letterOf = (end: ShellEnd): Letter => {
  const { words, state } = wordsOf(end)
  return {
    text: `Background shell ${end.id} ended (${words}) while your last turn was ending, before you read its answer: its output is in that turn's last tool call. Go on from it; no other notice comes.`,
    description: `shell ${end.id} ${words}`,
    metadata: { source: "shell", shellID: end.id, state },
  }
}
