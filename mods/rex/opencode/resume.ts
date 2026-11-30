// The TUI's Program Resume reporter (OSC 7577): it tells its terminal how to
// bring the TUI back after a restart, `opencode -s <root session>` for the
// session on screen (a bare `opencode` off one), and says it again each time
// that changes: a switch, a new session, the home route. `exit("user")` (the
// user quit) removes the record with `clear=1`, once; `exit("signal")`
// (SIGTERM, SIGHUP: the terminal itself is ending, when the record is
// needed) ends it with nothing sent. Disposing the root runs `exit("user")`,
// a no-op after a signal. Without a token (a terminal that does not take
// reports) it writes nothing. The token stays in the `mac` closure the TUI
// builds; only its hash leaves. Create it inside a Solid root.
import { Option, Result } from "effect"
import { type Accessor, createEffect, onCleanup } from "solid-js"
import { bodyOf, CLEAR, type Command, commandOf, pairOf, reportOf, signed } from "../resume.ts"

/** How the TUI ended: the user quit it, or a signal ended it with its terminal. */
export type Ended = "user" | "signal"

export interface ResumeReporter {
  /** Sends the current command again: the TUI got its terminal back (SIGCONT). */
  readonly again: () => void
  /** Ends reporting, the first time it runs: a user's end clears the record, a signal's leaves it. */
  readonly exit: (ended: Ended) => void
}

const silent: ResumeReporter = { again: () => {}, exit: () => {} }

/**
 * Report the command for `root` (the root session on screen) to the
 * terminal while `token` holds: once now, then on each change.
 */
export function reportResume(input: {
  /** The terminal's token, read from OSC7577_TOKEN; none sends nothing. */
  readonly token: Option.Option<string>
  /** SHA-256 of a text, as 64 lowercase hex characters. */
  readonly sha256: (text: string) => string
  /** The owning process: the TUI's. */
  readonly pid: number
  /** Milliseconds since the epoch. */
  readonly now: () => number
  /** Writes one report to the terminal; may throw once the terminal is gone. */
  readonly write: (report: string) => void
  readonly root: Accessor<Option.Option<string>>
  /** Solid's own, or the reactive build's in a test. */
  readonly solid?: { readonly createEffect: typeof createEffect; readonly onCleanup: typeof onCleanup }
}): ResumeReporter {
  return Option.match(input.token, {
    onNone: () => silent,
    onSome: (token) => {
      const solid = input.solid ?? { createEffect, onCleanup }
      let sent: Option.Option<Command> = Option.none()
      let ended = false

      const send = (command: Command) => {
        const body = bodyOf({ pid: input.pid, time: Math.floor(input.now() / 1000), command })
        sent = Option.some(command)
        Result.try(() => input.write(reportOf(body, input.sha256(signed(body, token)))))
      }

      const show = (command: Command) => {
        if (ended || Option.exists(sent, (last) => pairOf(last) === pairOf(command))) return
        send(command)
      }

      solid.createEffect(() => show(commandOf(input.root())))
      const exit = (how: Ended) => {
        if (ended) return
        if (how === "user") send(CLEAR)
        ended = true
      }
      solid.onCleanup(() => exit("user"))
      return {
        again: () => Option.map(Option.filter(sent, () => !ended), send),
        exit,
      }
    },
  })
}
