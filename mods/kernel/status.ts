// The status of a session's running calls, given before its prompt cache lapses (no side request keeps it):
// while the session waits on calls (a cell waiting at its bound, or handles running while the session is idle),
// once before the cache's lifetime since the session's last request ends, the session gets one status of each
// running call, as its waiting cell's answer or as a wake. The session's own next request is what renews the
// cache; the status asks nothing else of the model, so its turn costs a cache read and a few output tokens.
import { Option } from "effect"

/** The longest lifetime of Anthropic's short cache: five minutes. */
export const SHORT_CACHE_MS = 300_000

/** When a session's newest request went out, and the lifetime its cache was written for (the cache mod's `clock`). */
export interface CacheTime {
  readonly at: number
  readonly ttlMs: number
}

/** How long before the cache lapses its status is due: 30 s on a five-minute cache (at 270 s), 5 minutes on an hour's (at 55 min). */
export const marginOf = (ttlMs: number): number => {
  if (ttlMs <= SHORT_CACHE_MS) return 30_000
  return 300_000
}

/** When the status is due: the cache's lifetime since the request, less its margin. */
export const statusDue = (time: CacheTime): number => time.at + time.ttlMs - marginOf(time.ttlMs)

/** Whether a status at `now` still finds the cache warm: past the lifetime it would only write a new one. */
export const warm = (time: CacheTime, now: number): boolean => now < time.at + time.ttlMs

/** One call still running, as its status names it. */
export interface Running {
  readonly name: string
  readonly handle: string
  /** How long it has run. */
  readonly ranMs: number
  /** Its last line of output, when it has one. */
  readonly last: Option.Option<string>
}

/** A subagent of the session still at work (or waiting on its own work), as its status names it. */
export interface RunningChild {
  readonly id: string
  readonly name: string
  /** What it waits on, in a few words: `working`, `waits on its shell`, … */
  readonly waits: string
  /** How long it has run. */
  readonly ranMs: number
}

/** The status's first line: nothing is asked of the model but to keep waiting. */
export const STATUS =
  "[status: these still run. Nothing is asked of you but to go on waiting: answer in a word and end your turn; each one's end wakes this session.]"

/** The wake's description, as the transcript names it. */
export const STATUS_DESCRIPTION = "Calls still running"

/** A duration as the status reads it: `4m 30s`, `55m 0s`, `12s`. */
export const ran = (ms: number): string => {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(seconds / 60)
  if (minutes === 0) return `${seconds}s`
  return `${minutes}m ${seconds % 60}s`
}

/** One call's line: its tool and handle, how long it has run, and its last line of output if it has one. */
const lineOf = (call: Running): string => {
  const head = `- ${call.name} → ${call.handle} · running ${ran(call.ranMs)}`
  return Option.match(call.last, { onNone: () => head, onSome: (last) => `${head} · last: ${last}` })
}

/** One subagent's line: its name and session, what it waits on, how long it has run. */
const childLine = (child: RunningChild): string => `- subagent ${child.name} (${child.id}) · ${child.waits} · ${ran(child.ranMs)}`

/** The status of the running calls and subagents: the plain first line, then a line each. */
export const statusLines = (calls: ReadonlyArray<Running>, children: ReadonlyArray<RunningChild> = []): ReadonlyArray<string> => [
  STATUS,
  ...calls.map(lineOf),
  ...children.map(childLine),
]
