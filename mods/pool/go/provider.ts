// OpenCode Go as a pool provider: its data and its limit reader, over the pool
// the host paces for its integration (its API keys, and the key's three meters
// served as a quota RPC, go/usage.ts). It gives no resets. Today's modules answer
// as they are (provider/adapt.ts); nothing reads this Layer yet.
import { Option } from "effect"
import { MONTH_WINDOW, retryAfterMs, TRACKED_WINDOWS } from "../quota.ts"
import { poolLayer } from "../provider/adapt.ts"
import { type Answer, type Limit, type Provider, ProviderId, WindowKey } from "../provider/domain.ts"

export const provider: Provider = {
  id: ProviderId.make("go"),
  name: "OpenCode Go",
  integrations: ["opencode-go"],
  login: "key",
  windows: [...TRACKED_WINDOWS, MONTH_WINDOW].map((name) => WindowKey.make(name)),
  resets: false,
  admission: { placement: "client", gated: false },
}

/** What an OpenCode Go answer says of a limit: a 401 is the key's; past a meter's limit it answers 429, until its `retry-after`. */
export const limitOf = (answer: Answer, now: number): Option.Option<Limit> => {
  if (answer._tag !== "Http") return Option.none()
  if (answer.status === 401) return Option.some({ kind: "unauthorized", scope: "account" })
  if (answer.status !== 429) return Option.none()
  return Option.some({
    kind: "usage-limit",
    scope: "account",
    ...Option.match(retryAfterMs(answer.header("retry-after"), now), { onNone: () => ({}), onSome: (ms) => ({ until: now + ms }) }),
  })
}

/** The provider over the pool of its integration (`layerOf` names another pool than its own). */
export const layer = poolLayer({ provider, limitOf })
export const layerOf = (pool: Parameters<typeof poolLayer>[1]) => poolLayer({ provider, limitOf }, pool)
