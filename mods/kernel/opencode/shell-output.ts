// The newest line of a shell's output, for the status of a kept call that runs one (status.ts). The shell tool
// reports no output as progress, so the host's `shell.created` names each shell with the session and the call
// that ran it and the file its output goes to; a status reads the end of that file when it asks.
import { Array as Arr, Clock, Effect, Option, Predicate } from "effect"
import { tail } from "../filestore/files.ts"
import type { Json } from "../frame.ts"

/** A shell the host created, as the kernel reads it. */
export interface Created {
  readonly sessionID: string
  readonly callID: string
  readonly command: string
  readonly file: string
  readonly started: number
}

/** How a call's newest line of output is read, for a call of tool `id` with `input`; none when it is not read so. */
export type Follow = (id: string, input: Json) => Effect.Effect<Option.Option<Effect.Effect<Option.Option<string>>>>

/** The shells kept to be found: the newest this many. */
const KEPT = 200
/** How much of a file's end is read for its newest line. */
const TAIL_BYTES = 4_096
/** A shell may be reported up to this long before its call says it started (clocks of two processes). */
const SKEW_MS = 1_000

/** A shell's info as `shell.created` carries it, as much as is read here. */
interface Info {
  readonly id: string
  readonly command: string
  readonly file: string
  readonly metadata: { readonly sessionID?: unknown; readonly callID?: unknown }
  readonly time: { readonly started: number }
}

/** The shell `shell.created` names, when it says the session and call that ran it. */
export const createdOf = (info: Info): Option.Option<Created> =>
  Option.flatMap(Option.liftPredicate(info.metadata.sessionID, Predicate.isString), (sessionID) =>
    Option.map(Option.liftPredicate(info.metadata.callID, Predicate.isString), (callID) => ({
      sessionID,
      callID,
      command: info.command,
      file: info.file,
      started: info.time.started,
    })),
  )

/** The newest non-blank line of `text`, trimmed. */
export const lastLine = (text: string): Option.Option<string> =>
  Option.map(
    Arr.findLast(text.split("\n"), (line) => line.trim() !== ""),
    (line) => line.trim(),
  )

/** The command a shell call's input runs. */
const commandOf = (input: Json): Option.Option<string> =>
  Option.flatMap(Option.liftPredicate(input, Predicate.hasProperty("command")), (asked) => Option.liftPredicate(asked.command, Predicate.isString))

export const make = () => {
  const recent: Array<Created> = []
  /** The newest line of the newest shell of the call that runs `command`, created once it started. */
  const last = (sessionID: string, callID: string, command: string, since: number) =>
    Effect.suspend(() =>
      Option.match(
        Arr.findLast(recent, (shell) => shell.sessionID === sessionID && shell.callID === callID && shell.command === command && shell.started >= since - SKEW_MS),
        { onNone: () => Effect.succeedNone, onSome: (shell) => Effect.map(tail(shell.file, TAIL_BYTES), lastLine) },
      ),
    )
  return {
    seen: (shell: Created) =>
      Effect.sync(() => {
        recent.push(shell)
        recent.splice(0, Math.max(0, recent.length - KEPT))
      }),
    /** A shell call of `sessionID`'s kernel call `callID` is read from its shell's output file. */
    follow:
      (sessionID: string, callID: string): Follow =>
      (id, input) =>
        Option.match(Option.filter(commandOf(input), () => id === "shell"), {
          onNone: () => Effect.succeedNone,
          onSome: (command) => Effect.map(Clock.currentTimeMillis, (since) => Option.some(last(sessionID, callID, command, since))),
        }),
  }
}
