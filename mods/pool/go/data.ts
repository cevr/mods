// OpenCode Go's data as a pool provider: its name, integrations, windows and
// login. The catalog (provider/catalog.ts) joins it with the other providers';
// nothing here but the domain's shapes may be imported.
import { type Provider, ProviderId, keyOf, MONTH, rolling } from "../provider/domain.ts"

export const PROVIDER: Provider = {
  id: ProviderId.make("go"),
  name: "OpenCode Go",
  integrations: ["opencode-go"],
  login: "key",
  windows: [keyOf(rolling(300)), keyOf(rolling(10_080)), keyOf(MONTH)],
  resets: false,
  admission: { placement: "client", gated: false },
}
