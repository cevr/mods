// Claude as a pool provider: its data and its limit reader, over the pool the
// host runs for its integration (its logins, and the auth plugin's quota RPC).
// Today's modules answer as they are (provider/adapt.ts); nothing reads this
// Layer yet.
import { Option } from "effect"
import { DEFINED_MODEL_WINDOWS, refusalScope, retryAfterMs, TRACKED_WINDOWS } from "../quota.ts"
import { poolLayer } from "../provider/adapt.ts"
import { type Answer, type Limit, type Provider, ProviderId, WindowKey } from "../provider/domain.ts"

export const provider: Provider = {
  id: ProviderId.make("anthropic"),
  name: "Claude",
  integrations: ["anthropic"],
  login: "oauth",
  windows: [...TRACKED_WINDOWS, ...DEFINED_MODEL_WINDOWS].map((name) => WindowKey.make(name)),
  resets: true,
  admission: { placement: "pool", gated: false },
}

const UNIFIED = "anthropic-ratelimit-unified-"
/** The account windows a rejection names (`representative-claim`), by their header name. */
const CLAIMED = new Map([["five_hour", "5h"], ["seven_day", "7d"]])

const epochSeconds = (text: Option.Option<string>): Option.Option<number> =>
  Option.filter(Option.map(text, (value) => Number(value) * 1000), (at) => Number.isFinite(at) && at > 0)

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
  const wait = Option.map(retryAfterMs(answer.header("retry-after"), now), (ms) => now + ms)
  if (refusalScope(429, answer.header) === "model")
    return Option.some({
      kind: "rate-limit",
      scope: "model",
      ...Option.match(answer.model, { onNone: () => ({}), onSome: (model) => ({ model }) }),
      ...Option.match(wait, { onNone: () => ({}), onSome: (until) => ({ until }) }),
    })
  const claimed = Option.flatMap(answer.header(`${UNIFIED}representative-claim`), (claim) => Option.fromUndefinedOr(CLAIMED.get(claim)))
  const reset = Option.orElse(
    Option.flatMap(claimed, (window) => epochSeconds(answer.header(`${UNIFIED}${window}-reset`))),
    () => epochSeconds(answer.header(`${UNIFIED}reset`)),
  )
  return Option.some({
    kind: "usage-limit",
    scope: "account",
    ...Option.match(Option.orElse(reset, () => wait), { onNone: () => ({}), onSome: (until) => ({ until }) }),
  })
}

/** The provider over the pool of its integration (`pool` names another than its own). */
export const layer = poolLayer({ provider, limitOf })
export const layerOf = (pool: Parameters<typeof poolLayer>[1]) => poolLayer({ provider, limitOf }, pool)
