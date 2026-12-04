// Today's providers as data, in the domain's shapes: what the catalog
// (mods/pool/provider/catalog.ts) must hold for the core to read no provider's
// name and still store, send and say what it does today. It is the example the
// stored laws run green on; each provider's part belongs in its own folder's
// data.ts, which the catalog joins.
import { Option, Schema } from "effect"
import { type Defaults, keyOf, KindRule, MONTH, type Provider, ProviderId, REPORT_METHOD, ReportField, rolling } from "../domain.ts"

const FIVE_HOURS = rolling(300)
const WEEK = rolling(10_080)
const TRACKED = [keyOf(FIVE_HOURS), keyOf(WEEK)]

const anthropic: Provider = {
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
}

const chatgpt: Provider = {
  id: ProviderId.make("chatgpt"),
  name: "Codex",
  integrations: ["openai"],
  login: "oauth",
  windows: TRACKED,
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

const antigravity: Provider = {
  id: ProviderId.make("antigravity"),
  name: "Antigravity",
  integrations: ["antigravity"],
  login: "app",
  windows: ["gemini", "claude-gpt"].flatMap((group) => [keyOf(FIVE_HOURS, Option.some(group)), keyOf(WEEK, Option.some(group))]),
  resets: false,
  reports: true,
  signIn: { prefix: "agy" },
  admission: { placement: "client", gated: true },
}

const go: Provider = {
  id: ProviderId.make("go"),
  name: "OpenCode Go",
  integrations: ["opencode-go"],
  login: "key",
  windows: [...TRACKED, keyOf(MONTH)],
  resets: false,
  admission: { placement: "client", gated: false },
}

export const PROVIDERS: ReadonlyArray<Provider> = [anthropic, chatgpt, antigravity, go]

export const DEFAULTS: Defaults = {
  integration: "anthropic",
  spill: [{ from: anthropic.id, to: chatgpt.id }],
}

/** The wire's tables, as a reporting provider's data.ts spells them under its id and the catalog joins them. */
export const REPORT_METHODS = { antigravity: REPORT_METHOD } as const
export const REPORT_FIELDS = { antigravity: ReportField } as const
/** The owner's options that are one provider's own, under its id: here any object stands for that provider's own schema. */
export const OPTION_FIELDS = { antigravity: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)) } as const
