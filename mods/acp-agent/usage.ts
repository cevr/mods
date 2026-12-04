// agy's usage as we count it: one row per turn (its session, model and
// tokens), and the quota as agy last said it (its tier; out until a time).
// ACP reports no share used: the share comes from agy's /usage (logins.ts), and this
// line counts tokens since the last reset seen, the fallback when /usage was not read.
import { Array as Arr, Option, Schema } from "effect"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { Tokens } from "./turn.ts"

/**
 * One agy turn as counted: when it ended, its session, model and tokens, and the login it ran on (none on a row
 * kept before the login was recorded: such a turn is no login's spend). The pool keeps it as the Spend
 * `agy-turn:<sessionID>:<at>` (mods/pool/antigravity/spends.ts), so a turn told twice is kept once.
 */
export const Turn = Schema.Struct({
  at: Schema.Finite,
  sessionID: Schema.String,
  model: Schema.String,
  tokens: Tokens,
  login: Schema.optionalKey(Schema.String),
})
export type Turn = typeof Turn.Type

/** agy's quota as last seen: its plan's tier, the reset agy last named, and whether a turn found it used up. */
export const Quota = Schema.Struct({
  tier: Schema.optionalKey(Schema.String),
  outUntil: Schema.optionalKey(Schema.Finite),
  lastReset: Schema.optionalKey(Schema.Finite),
})
export type Quota = typeof Quota.Type

/** Several turns' tokens added up. */
export const sum = (turns: ReadonlyArray<Turn>): Tokens =>
  Arr.reduce(turns, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thought: 0 }, (total, turn) => ({
    input: total.input + turn.tokens.input,
    output: total.output + turn.tokens.output,
    cacheRead: total.cacheRead + turn.tokens.cacheRead,
    cacheWrite: total.cacheWrite + turn.tokens.cacheWrite,
    thought: total.thought + turn.tokens.thought,
  }))

const short = (n: number): string => {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`
  return String(n)
}

/** The turns counted since the last reset seen (all of them when none was seen). */
export const sinceReset = (turns: ReadonlyArray<Turn>, quota: Quota): ReadonlyArray<Turn> =>
  Option.match(Option.fromUndefinedOr(quota.lastReset), {
    onNone: () => turns,
    onSome: (reset) => turns.filter((turn) => turn.at >= reset),
  })

/**
 * The pool report's agy line: `agy (<tier>)  <n> turns · in 12k · out 3k · cache 40k counted since <reset>` and,
 * while a turn found the quota used up, `· out until <time>`. No share: the logins' rows carry it (logins.ts).
 */
export const reportLine = (turns: ReadonlyArray<Turn>, quota: Quota, now: number, timeZone?: string): string => {
  const counted = sinceReset(turns, quota)
  const tokens = sum(counted)
  const tier = Option.match(Option.fromUndefinedOr(quota.tier), { onNone: () => "agy", onSome: (name) => `agy (${name})` })
  const since = Option.match(Option.fromUndefinedOr(quota.lastReset), {
    onNone: () => "counted",
    onSome: (reset) => `counted since ${formatNotificationTime(reset, timeZone)}`,
  })
  const out = Option.match(Option.filter(Option.fromUndefinedOr(quota.outUntil), (until) => until > now), {
    onNone: () => "",
    onSome: (until) => ` · out until ${formatNotificationTime(until, timeZone)}`,
  })
  return `${tier}  ${counted.length} turns · in ${short(tokens.input)} · out ${short(tokens.output)} · cache ${short(tokens.cacheRead)} ${since}${out}`
}
