// How long one await of a tool call may hold a cell, by who runs it (kernel-never-stalls). A root's turn is the
// owner's: no await of a call holds it past `HOLD_MS`. A subagent's turn ends in its hand-back, so it is held at
// most to its cell's remaining wait, where it would be cut. An automation has no session waiting on it, so it is
// never held short. The shell's own time inputs are clamped to the hold, so a foreground command answers its
// running handle there and its end is told by the host's shell notice.
import { Option, Schema } from "effect"
import type { Json } from "./frame.ts"

/** The most one await of a call holds a root's cell, in ms: the owner's "about 10 seconds". */
export const HOLD_MS = 10_000

/**
 * The most a root's whole cell waits on its calls, in ms: the owner's 30 s. Each await is held to the hold within it,
 * so the cell gives the turn back within it, and its prompt cache (status.ts `statusDue`, 30 s before it lapses) is
 * never outrun: a root's cell is never cut for its status.
 */
export const ROOT_WAIT_MS = 30_000

/** Who a cell runs for: the owner's root session, a subagent, or an automation no session waits on. */
export type Role = "root" | "subagent" | "automation"

/** The hold of one call made `remainingMs` before its cell's bound: none for an automation; 0 once the wait is spent. */
export const holdOf = (role: Role, remainingMs: number): Option.Option<number> => {
  const left = Math.max(0, remainingMs)
  if (role === "automation") return Option.none()
  if (role === "root") return Option.some(Math.min(HOLD_MS, left))
  return Option.some(left)
}

/** The most a cell of `role` waits on its calls, short of the kernel's own wait: a root's `ROOT_WAIT_MS`; none for the others. */
export const waitOf = (role: Role): Option.Option<number> => {
  if (role === "root") return Option.some(ROOT_WAIT_MS)
  return Option.none()
}

/** The shell tool's inputs that hold a cell: a foreground command's `timeout` (left out or 0: until it exits) and a wait's `ms`. */
const ShellInput = Schema.Struct({
  action: Schema.optionalKey(Schema.String),
  background: Schema.optionalKey(Schema.Boolean),
  timeout: Schema.optionalKey(Schema.Number),
  ms: Schema.optionalKey(Schema.Number),
})

/** `asked`, unless it is left out, 0 (no limit) or past the hold: then the hold, never under 1 ms (the shell reads 0 as no limit). */
const within = (asked: Option.Option<number>, hold: number): number =>
  Option.getOrElse(
    Option.filter(asked, (ms) => ms > 0 && ms <= hold),
    () => Math.max(1, hold),
  )

/** Any object input, its fields as given. */
const Fields = Schema.Record(Schema.String, Schema.Json)

/**
 * The shell tool's input with its limit clamped to `hold`: a foreground run's `timeout`, a wait's `ms`. A background
 * start passes as written (a limit would kill it), and so do the actions that answer at once (check, kill, list).
 */
export const clampShell = (input: Json, hold: number): Json =>
  Option.match(Option.all({ fields: Schema.decodeUnknownOption(Fields)(input), shell: Schema.decodeUnknownOption(ShellInput)(input) }), {
    onNone: () => input,
    onSome: ({ fields, shell }) =>
      Option.match(Option.fromUndefinedOr(shell.action), {
        onSome: (action) => {
          if (action === "wait") return { ...fields, ms: within(Option.fromUndefinedOr(shell.ms), hold) }
          return input
        },
        onNone: () => {
          if (shell.background === true) return input
          return { ...fields, timeout: within(Option.fromUndefinedOr(shell.timeout), hold) }
        },
      }),
  })
