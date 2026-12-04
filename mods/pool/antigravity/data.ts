// Antigravity's data as a pool provider: its name, integrations, windows, its
// sign-in prefix, the wire keys its hosts report under, and the owner's options
// that are its own. The catalog (provider/catalog.ts) joins it with the other
// providers'; nothing here but the domain's shapes may be imported.
import { Option, Schema } from "effect"
import { type Provider, ProviderId, keyOf, REPORT_METHOD, ReportField, rolling } from "../provider/domain.ts"

const FIVE_HOURS = rolling(300)
const WEEK = rolling(10_080)

const GROUPS = ["gemini", "claude-gpt"]

/** Its id, spelled here once: the catalog keys its wire tables by it. */
export const ID = "antigravity" as const

export const PROVIDER: Provider = {
  id: ProviderId.make(ID),
  name: "Antigravity",
  integrations: [ID],
  login: "app",
  windows: GROUPS.flatMap((group) => [keyOf(FIVE_HOURS, Option.some(group)), keyOf(WEEK, Option.some(group))]),
  resets: false,
  reports: true,
  signIn: { prefix: "agy" },
  admission: { placement: "client", gated: true },
}

/** The status method and the fleet report's field its hosts answer under: its id. */
export const REPORT = REPORT_METHOD
export const FIELD = ReportField
/** The owner's options that are its own, under its id. */
export const OPTION = Schema.optionalKey(Schema.Record(Schema.String, Schema.Json))
