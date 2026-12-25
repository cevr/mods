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
  admission: { placement: "client", gated: true, unrated: 16 },
  // Its Gemini group's quota is "consumed proportionally to the cost of the tokens" (agy usage --json): the group is one
  // family, `Gemini` (agy's Gemini Helium and Gemini 4 models; written with a capital so an older id such as `gemini-3-pro`, cut to
  // `gemini`, weighs as no row, as the price table pins), priced by its models' rows. The rows are
  // a prior only (their ratios; the scale is learned): Google's Gemini API ratios, input 1, cached input 0.1, output 6
  // (a guess for agy's Gemini 4 models, which publish no price). agy reports three kinds; it stores no cache writes.
  models: {
    family: { pattern: "^(gemini)(?:-4-|-helium)", capital: true },
    prices: {
      "gemini-4-neon": [2, 2, 0.2, 12],
      "gemini-4-carbon": [2, 2, 0.2, 12],
      "gemini-helium": [2, 2, 0.2, 12],
      "gemini-4-argon": [2, 2, 0.2, 12],
    },
    kinds: ["input", "cacheRead", "output"],
    groups: { gemini: "^gemini", "claude-gpt": "^(?!gemini)" },
    // The Gemini group's three models draw it down at their own API prices (reported December 2026: input $1.50,
    // $3 and $4 per million tokens for the model Helium replaced, Neon and Carbon; Helium is assumed at the same
    // class and rate; output five times input for each): counted in Neon's units, Neon the default. Argon and the
    // Claude & GPT group have no weight here and count as they did.
    weights: { "gemini-helium": 1 / 2, "gemini-4-carbon": 4 / 3 },
  },
}

/** The status method and the fleet report's field its hosts answer under: its id. */
export const REPORT = REPORT_METHOD
export const FIELD = ReportField

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0))

/** The pool's `antigravity` option: `false` reads nothing; else where to read, all defaulted. */
export const PoolOption = Schema.Union([
  Schema.Literal(false),
  Schema.Struct({
    /** The CLI's profile; default the managed one, `$XDG_STATE_HOME/opencode-pool/antigravity/profiles/default`. */
    profile: Schema.optionalKey(Schema.String),
    /** The state file; default `$XDG_STATE_HOME/opencode-pool/antigravity.json`. */
    stateFile: Schema.optionalKey(Schema.String),
    /** `personal` (the daily host first, the default) or `business` (production first). */
    auth: Schema.optionalKey(Schema.Literals(["personal", "business"])),
    /**
     * Read and ignored (an owner's configuration that sets it stays valid; the status says so once): how many
     * Gemini agents start is each agy login's width under its pace line (worth), never a count.
     */
    geminiCap: Schema.optionalKey(
      Schema.Struct({
        perAgent: Schema.optionalKey(PositiveInt),
        fleet: Schema.optionalKey(PositiveInt),
      }),
    ),
  }),
])
export type PoolOption = typeof PoolOption.Type

/** The owner's options that are its own, under its id. */
export const OPTION = Schema.optional(PoolOption)
