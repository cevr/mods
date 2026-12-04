// ChatGPT's data as a pool provider: its name, integrations, windows, resets and
// models. The catalog (provider/catalog.ts) joins it with the other providers';
// nothing here but the domain's shapes may be imported.
import { KindRule, type Provider, ProviderId, keyOf, rolling } from "../provider/domain.ts"

const FIVE_HOURS = rolling(300)
const WEEK = rolling(10_080)

export const PROVIDER: Provider = {
  id: ProviderId.make("chatgpt"),
  name: "Codex",
  integrations: ["openai"],
  login: "oauth",
  windows: [keyOf(FIVE_HOURS), keyOf(WEEK)],
  resets: true,
  reset: {
    key: "codex",
    kinds: [{ kind: "codex", label: "Codex reset" }],
    kind: KindRule.cases.One.make({ kind: "codex" }),
    clears: "all",
    names: {},
    deadline: "restarted",
  },
  models: {
    family: { pattern: "^gpt-[\\d.]+-(.+)$", capital: false },
    prices: {
      "gpt-6.1-sol": [2, 2.5, 0.1, 10],
      "gpt-6-luna": [0.1, 0.125, 0.01, 0.5],
      "gpt-6-astra": [10, 12.5, 1, 50],
      "gpt-5.6-luna": [0.2, 0.25, 0.02, 1.2],
    },
    kinds: ["input", "cacheRead", "output"],
  },
  admission: { placement: "client", gated: false },
}
