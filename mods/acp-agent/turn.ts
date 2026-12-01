// One ACP turn as the agent ended it: its usage and how it ended. The
// prompt's answer (`session/prompt`) carries `stopReason` and agy's `usage`;
// a turn agy refused or failed carries its error's text. A quota limit
// reads as agy and T3 Code (AntigravityTurnOutcome.ts) word it: a `refusal`
// stop or `reason:QUOTA_EXHAUSTED`, with its reset as
// `quotaResetTimeStamp:<ISO>`, `quotaResetDelay:<dur>`, `retryDelay:<dur>`
// or "Resets in <dur>." (a Go duration).
import { Array as Arr, DateTime, Option, Schema } from "effect"

/** agy's usage object on a `session/prompt` answer (measured, agy 1.5.21). */
export const PromptUsage = Schema.Struct({
  inputTokens: Schema.optionalKey(Schema.Finite),
  outputTokens: Schema.optionalKey(Schema.Finite),
  cachedReadTokens: Schema.optionalKey(Schema.Finite),
  cachedWriteTokens: Schema.optionalKey(Schema.Finite),
  thoughtTokens: Schema.optionalKey(Schema.Finite),
  totalTokens: Schema.optionalKey(Schema.Finite),
})
export type PromptUsage = typeof PromptUsage.Type

/** A turn's tokens, each zero when agy did not say. */
export const Tokens = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cacheRead: Schema.Finite,
  cacheWrite: Schema.Finite,
  thought: Schema.Finite,
})
export type Tokens = typeof Tokens.Type

const count = (value: PromptUsage[keyof PromptUsage]): number => Option.getOrElse(Option.fromUndefinedOr(value), () => 0)

/** The tokens of agy's usage object. */
export const tokensOf = (usage: PromptUsage): Tokens => ({
  input: count(usage.inputTokens),
  output: count(usage.outputTokens),
  cacheRead: count(usage.cachedReadTokens),
  cacheWrite: count(usage.cachedWriteTokens),
  thought: count(usage.thoughtTokens),
})

/** How a turn ended: done with its answer, out of quota until a time (when agy said one), or failed with why. */
export const Outcome = Schema.TaggedUnion({
  Done: { text: Schema.String },
  Exhausted: { resetAt: Schema.optionalKey(Schema.Finite), text: Schema.String },
  Failed: { reason: Schema.String },
})
export type Outcome = typeof Outcome.Type

const QUOTA = [/\breason:QUOTA_EXHAUSTED\b/, /\bRESOURCE_EXHAUSTED\b/, /\bquota (?:reached|exceeded|exhausted)\b/i, /\bexhausted your quota\b/i]
const DURATION = "((?:\\d+(?:\\.\\d+)?(?:ns|us|µs|ms|h|m|s))+)"
const DELAYS = [
  new RegExp(`\\bquotaResetDelay:${DURATION}`),
  new RegExp(`\\bretryDelay:${DURATION}`),
  new RegExp(`\\bResets in ${DURATION}`, "i"),
]
const STAMP = /\bquotaResetTimeStamp:([^\s\]]+)/
const PART = /(\d+(?:\.\d+)?)(ns|us|µs|ms|h|m|s)/g
const UNIT_MS = new Map([["ns", 1e-6], ["us", 1e-3], ["µs", 1e-3], ["ms", 1], ["s", 1e3], ["m", 60e3], ["h", 3600e3]])

/** A Go duration's length in ms (`1h8m38s`, `4m42.5s`). */
export const durationMs = (text: string): number =>
  Arr.reduce(Array.from(text.matchAll(PART)), 0, (total, [, amount, unit]) => total + Number(amount) * Option.getOrElse(Option.fromUndefinedOr(UNIT_MS.get(String(unit))), () => 0))

const captured = (pattern: RegExp, text: string): Option.Option<string> =>
  Option.flatMap(Option.fromNullishOr(pattern.exec(text)), (match) => Option.fromUndefinedOr(match[1]))

/** When the quota that `text` reports resets: its timestamp, else now plus its delay; none when it names neither. */
export const resetAtOf = (text: string, now: number): Option.Option<number> =>
  Option.orElse(
    Option.map(Option.flatMap(captured(STAMP, text), (stamp) => DateTime.make(stamp)), DateTime.toEpochMillis),
    () => Arr.findFirst(DELAYS, (pattern) => captured(pattern, text).pipe(Option.map((delay) => now + durationMs(delay)))),
  )

/** Whether `text` reports a quota limit. */
export const isQuota = (text: string): boolean => QUOTA.some((pattern) => pattern.test(text))

/** What one turn's end says: a refusal stop or a quota text is the quota; any other error a failure; else done. */
export const outcomeOf = (stopReason: string, text: string, error: Option.Option<string>, now: number): Outcome => {
  const said = Option.getOrElse(error, () => "")
  if (stopReason === "refusal" || isQuota(said))
    return Option.match(resetAtOf(said, now), {
      onNone: () => Outcome.cases.Exhausted.make({ text: said }),
      onSome: (resetAt) => Outcome.cases.Exhausted.make({ resetAt, text: said }),
    })
  return Option.match(error, {
    onNone: () => Outcome.cases.Done.make({ text }),
    onSome: (reason) => Outcome.cases.Failed.make({ reason }),
  })
}
