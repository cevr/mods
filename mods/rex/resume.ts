// How OpenCode resumes after its terminal restarts, as a Program Resume
// report (OSC 7577): the command that brings the TUI back (`opencode -s
// <root session>`, or a bare `opencode` off a session), the TUI's pid, the
// time, and a mac that proves the TUI knows the token its terminal gave it in
// OSC7577_TOKEN. `clear` removes the record when the user ends the TUI. Pure:
// the TUI (opencode/resume.ts) supplies the hash, the clock and the writes,
// and holds the token. The protocol:
// https://www.superlogical.com/rex/docs/build/program-resume.md
import { Match, Option } from "effect"
import { Base64 } from "effect/encoding"

/** The variable a supporting terminal sets: its token. Absent, the terminal does not take reports and nothing is sent. */
export const TOKEN_VARIABLE = "OSC7577_TOKEN"

/** The program the record runs: a bare name, looked up on the PATH the terminal resumes in. */
export const PROGRAM = "opencode"

const ESC = "\u001b"

/** The command a report carries, or `clear` to remove the record. */
export type Command = { readonly type: "argv"; readonly argv: ReadonlyArray<string> } | { readonly type: "clear" }

/** The command that removes the record. */
export const CLEAR: Command = { type: "clear" }

/** One report's keys before its mac: the owning process, when it was made (seconds since the epoch), and its command. */
export interface Resume {
  readonly pid: number
  readonly time: number
  readonly command: Command
}

/** Whether `text` holds a control character (C0, DEL or C1), which no argument of a report may. */
const hasControl = (text: string) =>
  Array.from(text).some((char) => {
    const code = char.charCodeAt(0)
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f)
  })

/**
 * The command that brings the TUI back: `opencode -s <root>` on a session,
 * a bare `opencode` off one; none when the id cannot be reported (a control
 * character), so the caller clears the record instead of leaving a stale one.
 */
export const commandOf = (root: Option.Option<string>): Command =>
  Option.match(root, {
    onNone: (): Command => ({ type: "argv", argv: [PROGRAM] }),
    onSome: (id): Command =>
      Option.match(Option.liftPredicate(id, (it) => it !== "" && !hasControl(it)), {
        onSome: (ok): Command => ({ type: "argv", argv: [PROGRAM, "-s", ok] }),
        onNone: (): Command => CLEAR,
      }),
  })

/** The body a report signs: every key but the mac, in the order sent. */
export const bodyOf = (resume: Resume): string => `pid=${resume.pid}:time=${resume.time}:${pairOf(resume.command)}`

/** The command's one pair: `clear=1`, or `argv=` its arguments, each base64, joined by `,`. Two commands are the same when their pairs are. */
export const pairOf = (command: Command): string =>
  Match.value(command).pipe(
    Match.discriminatorsExhaustive("type")({
      clear: () => "clear=1",
      argv: (it) => `argv=${it.argv.map((arg) => Base64.encode(arg)).join(",")}`,
    }),
  )

/** The text whose SHA-256 is the mac: the body, one `:`, the token. Never written anywhere; only hashed. */
export const signed = (body: string, token: string): string => `${body}:${token}`

/** The whole report: the body with its mac last, between OSC 7577 and ST. */
export const reportOf = (body: string, mac: string): string => `${ESC}]7577;${body}:mac=${mac}${ESC}\\`
