// The OpenCode Go key's three meters as the pool's windows. The usage endpoint
// (go/usage.ts reads it) answers `{ usage: { rolling, weekly, monthly } }`, each
// `{ status: "ok" | "rate-limited", percent, resetsAt }`; they read as the pool's
// `5h`, `7d` and `1mo` windows, and a window rate-limited (or at 100%) refuses
// the key for its usage limit until the latest such reset. Pure: the read, the
// key and the endpoint stay in go/usage.ts.
import { Array as Arr, Match, Option, Schema } from "effect"
import { MONTH_WINDOW, type QuotaReading, type QuotaWindow } from "../quota.ts"

/** The answer's windows, by the provider's names, as the pool names them. */
export const WINDOWS = [
  ["rolling", "5h"],
  ["weekly", "7d"],
  ["monthly", MONTH_WINDOW],
] as const

const Window = Schema.Struct({
  status: Schema.String,
  percent: Schema.Finite,
  resetsAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
type Window = typeof Window.Type
const decodeWindow = Schema.decodeUnknownOption(Window)

/** The usage endpoint's answer: one meter per limit by the provider's name, each read on its own. */
export const Answer = Schema.Struct({ usage: Schema.Record(Schema.String, Schema.Unknown) })
export type Answer = typeof Answer.Type
/** The endpoint's body as its answer; none when it does not read. */
export const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Answer))

/** Why a window is limited: the provider says so, or it is used up. */
const limited = (window: Window) => window.status === "rate-limited" || window.percent >= 100

/** A meter as the pool's window: used up when limited, its reset when it names one that parses. */
const shownOf = (name: string, window: Window): QuotaWindow => {
  const used = Math.min(Math.max(window.percent / 100, 0), 1)
  const base = { name, utilization: Match.value(limited(window)).pipe(Match.when(true, () => 1), Match.orElse(() => used)) }
  return Option.match(Option.filter(Option.map(Option.fromNullishOr(window.resetsAt), Date.parse), Number.isFinite), {
    onNone: () => base,
    onSome: (resetAt) => ({ ...base, resetAt }),
  })
}

/**
 * The usage answer as a reading; none when no window reads. A window whose reset does not parse keeps its use; a
 * limited window refuses the key until the latest limited window's reset (none when no limited one names one).
 */
export const fromUsage = (answer: Answer, now: number): Option.Option<QuotaReading> => {
  const read = WINDOWS.flatMap(([key, name]) =>
    Option.toArray(Option.map(decodeWindow(answer.usage[key]), (window) => ({ shown: shownOf(name, window), limited: limited(window) }))))
  const windows = read.map((each) => each.shown)
  const ends = read.filter((each) => each.limited).flatMap((each) => Option.toArray(Option.fromUndefinedOr(each.shown.resetAt)))
  const base: QuotaReading = { at: now, windows, usage: { at: now, samples: 1 } }
  const refusal = Arr.match(ends, {
    onEmpty: (): QuotaReading["refusal"] => ({ kind: "usage-limit", cause: "the OpenCode Go usage meter reads a window at its limit" }),
    onNonEmpty: (all): QuotaReading["refusal"] => ({ kind: "usage-limit", until: Math.max(...all), cause: "the OpenCode Go usage meter reads a window at its limit" }),
  })
  return Option.map(Option.liftPredicate(read, (all) => all.length > 0), (all) =>
    Match.value(all.some((each) => each.limited)).pipe(
      Match.when(true, (): QuotaReading => ({ ...base, status: "rejected", refusal })),
      Match.orElse((): QuotaReading => ({ ...base, status: "allowed" })),
    ))
}

