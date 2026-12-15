// Claude's data as a pool provider: its name, integrations, windows, resets and
// models. The catalog (provider/catalog.ts) joins it with the other providers';
// nothing here but the domain's shapes may be imported.
import { Option } from "effect"
import { keyOf, KindRule, type Provider, ProviderId, rolling } from "../provider/domain.ts"

const FIVE_HOURS = rolling(300)
const WEEK = rolling(10_080)
const TRACKED = [keyOf(FIVE_HOURS), keyOf(WEEK)]

export const PROVIDER: Provider = {
  id: ProviderId.make("anthropic"),
  name: "Claude",
  integrations: ["anthropic"],
  login: "oauth",
  windows: [...TRACKED, keyOf(WEEK, Option.some("Fable"))],
  signIn: {},
  resets: true,
  reset: {
    key: "claude",
    kinds: [
      { kind: "session", label: "5-hour reset", notice: "5h reset", period: keyOf(FIVE_HOURS) },
      { kind: "weekly", label: "weekly reset" },
      { kind: "fable", label: "Fable reset" },
      { kind: "full", label: "full reset" },
    ],
    kind: KindRule.cases.Named.make({ givesBack: "fable", alone: { name: "five_hour", kind: "session" }, others: "weekly", both: "full" }),
    clears: "named",
    names: {
      five_hour: keyOf(FIVE_HOURS),
      seven_day: keyOf(WEEK),
      seven_day_overage_included: keyOf(WEEK, Option.some("Fable")),
      seven_day_opus: keyOf(WEEK, Option.some("Opus")),
      seven_day_sonnet: keyOf(WEEK, Option.some("Sonnet")),
    },
    deadline: "kept",
  },
  models: {
    family: { pattern: "^claude-([a-z]+)", capital: true },
    prices: {
      "claude-opus-5-5": [4, 5, 0.2, 20],
      "claude-sonnet-5-5": [2, 2.5, 0.2, 10],
      "claude-haiku-5-5": [0.1, 0.125, 0.01, 0.5],
      "claude-fable-5-1": [10, 12.5, 0.25, 50],
      "claude-fable-5-2": [8, 10, 0.2, 40],
    },
  },
  admission: { placement: "pool", gated: false },
  // A breakpoint names 5 minutes (written at 1.25x input) or an hour (2x); a read refreshes either. A role works in one
  // burst and then stops, so its requests write five minutes (the main session keeps the configured lifetime). An
  // implementor whose prompt has grown to 80k tokens waits on long shells and tests between requests: the hour's 2x
  // write costs it less than the pings and rewrites of five minutes (the daily riff of 2026-12-15), so it earns the hour.
  cache: { lifetimes: ["5m", "1h"], role: "5m", grown: { lifetime: "1h", atTokens: 80_000, roles: ["implementor"] } },
}
