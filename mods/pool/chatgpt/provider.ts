// ChatGPT (Codex) as a pool provider: its data and its limit reader, over the
// pool the host paces for its integration (its logins, and the account's usage
// meter served as a quota RPC, chatgpt/usage.ts). Today's modules answer as they
// are (provider/adapt.ts); nothing reads this Layer yet.
import { Option } from "effect"
import { retryAfterMs, TRACKED_WINDOWS } from "../quota.ts"
import { poolLayer } from "../provider/adapt.ts"
import { type Answer, type Limit, type Provider, ProviderId, WindowKey } from "../provider/domain.ts"
import { fromHeaders } from "./usage.ts"

export const provider: Provider = {
  id: ProviderId.make("chatgpt"),
  name: "Codex",
  integrations: ["openai"],
  login: "oauth",
  windows: TRACKED_WINDOWS.map((name) => WindowKey.make(name)),
  resets: true,
  admission: { placement: "client", gated: false },
}

/**
 * What a ChatGPT answer says of a limit: a 401 is the login's sign-in; a 429 is
 * the account's usage limit when its `x-codex-*` headers read it reached (until
 * the reset they name, else its `retry-after`), else a rate limit for its
 * `retry-after`.
 */
export const limitOf = (answer: Answer, now: number): Option.Option<Limit> => {
  if (answer._tag !== "Http") return Option.none()
  if (answer.status === 401) return Option.some({ kind: "unauthorized", scope: "account" })
  if (answer.status !== 429) return Option.none()
  const refusal = Option.flatMap(
    Option.fromUndefinedOr(fromHeaders((name) => Option.getOrNull(answer.header(name)), now)),
    (reading) => Option.fromUndefinedOr(reading.refusal),
  )
  const wait = Option.map(retryAfterMs(answer.header("retry-after"), now), (ms) => now + ms)
  const until = Option.orElse(Option.flatMap(refusal, (found) => Option.fromUndefinedOr(found.until)), () => wait)
  return Option.some({
    kind: Option.match(refusal, { onNone: () => "rate-limit" as const, onSome: () => "usage-limit" as const }),
    scope: "account",
    ...Option.match(until, { onNone: () => ({}), onSome: (at) => ({ until: at }) }),
  })
}

/** The provider over the pool of its integration (`layerOf` names another pool than its own). */
export const layer = poolLayer({ provider, limitOf })
export const layerOf = (pool: Parameters<typeof poolLayer>[1]) => poolLayer({ provider, limitOf }, pool)
