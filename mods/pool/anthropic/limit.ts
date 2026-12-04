// Why a Claude response refused a request and what its answer says of a limit:
// the pool's one reader of a Claude limit. The auth plugin's `refusalOf`
// decides a refusal with `refusalScope` here, and the pool reads an answer's
// limit with `limitOf`, which takes the same headers.
import { Match, Option } from "effect"
import { retryAfterMs, type RefusalScope } from "../quota.ts"
import type { Answer, Limit } from "../provider/domain.ts"

/** The account windows a plan refusal names (`anthropic-ratelimit-unified-representative-claim`), by their header name. */
const ACCOUNT_CLAIMS = new Map([["five_hour", "5h"], ["seven_day", "7d"]])

const UNIFIED = "anthropic-ratelimit-unified-"

const epochSeconds = (text: Option.Option<string>): Option.Option<number> =>
  Option.filter(Option.map(text, (value) => Number(value) * 1000), (at) => Number.isFinite(at) && at > 0)

/**
 * What a refused response holds, from its status and headers (`header`: one by name, none when absent): a 401 the
 * login; a 429 that reports the account's status (Anthropic's unified headers) the login only when that status is
 * `rejected` on the account's own window (its claim the five-hour or weekly window, that window not read under 100%
 * in the same headers); any other such 429 (a per-model or per-minute limit, a model's own window) the request's model
 * on that login alone, and so does a 429 with no account status at all, whatever other headers it carries: only the
 * account's own rejected window holds the login (workbox, 2026-11-29). A plan limit the headers miss still holds the
 * login through the account's reading, which the pool takes before the refusal.
 */
export const refusalScope = (status: number, header: (name: string) => Option.Option<string>): RefusalScope => {
  const unified = header("anthropic-ratelimit-unified-status")
  if (status !== 429) return "account"
  if (!Option.contains(unified, "rejected")) return "model"
  const window = Option.flatMap(header("anthropic-ratelimit-unified-representative-claim"), (claim) => Option.fromUndefinedOr(ACCOUNT_CLAIMS.get(claim)))
  if (Option.isNone(window)) return "model"
  const room = Option.exists(header(`anthropic-ratelimit-unified-${window.value}-utilization`), (text) => Number.isFinite(Number(text)) && Number(text) < 1)
  return Match.value(room).pipe(Match.when(true, (): RefusalScope => "model"), Match.orElse((): RefusalScope => "account"))
}

/** A response's header by name, none when it carried none. */
export type HeaderOf = (name: string) => Option.Option<string>

/** When the ends a Claude refusal names fall, in epoch ms, each when the headers name one. */
export interface Until {
  /** The claimed window's reset, else the overall one. */
  readonly reset: Option.Option<number>
  /** The `retry-after` deadline. */
  readonly retryAfter: Option.Option<number>
}

/**
 * When a Claude response's refusal ends, read from its headers once for both
 * readers (the pool's `limitOf` and the auth plugin's `refusalOf`): the
 * account's rejected window's reset (else the overall one), and its
 * `retry-after` as a deadline.
 */
export const untilOf = (header: HeaderOf, now: number): Until => {
  const claimed = Option.flatMap(header(`${UNIFIED}representative-claim`), (claim) => Option.fromUndefinedOr(ACCOUNT_CLAIMS.get(claim)))
  const reset = Option.orElse(
    Option.flatMap(claimed, (window) => epochSeconds(header(`${UNIFIED}${window}-reset`))),
    () => epochSeconds(header(`${UNIFIED}reset`)),
  )
  const retryAfter = Option.map(retryAfterMs(header("retry-after"), now), (ms) => now + ms)
  return { reset, retryAfter }
}

/**
 * What a Claude answer says of a limit, as the auth plugin and the pool read it
 * today: a 401 is the login's sign-in; a 429 that rejects the account on its own
 * window (`refusalScope`) is its usage limit until that window's reset (else the
 * overall one, else its `retry-after`); any other 429 limits the request's model
 * alone for its `retry-after`.
 */
export const limitOf = (answer: Answer, now: number): Option.Option<Limit> => {
  if (answer._tag !== "Http") return Option.none()
  if (answer.status === 401) return Option.some({ kind: "unauthorized", scope: "account" })
  if (answer.status !== 429) return Option.none()
  const ends = untilOf(answer.header, now)
  if (refusalScope(429, answer.header) === "model")
    return Option.some({
      kind: "rate-limit",
      scope: "model",
      ...Option.match(answer.model, { onNone: () => ({}), onSome: (model) => ({ model }) }),
      ...Option.match(ends.retryAfter, { onNone: () => ({}), onSome: (until) => ({ until }) }),
    })
  return Option.some({
    kind: "usage-limit",
    scope: "account",
    ...Option.match(Option.orElse(ends.reset, () => ends.retryAfter), { onNone: () => ({}), onSome: (until) => ({ until }) }),
  })
}
