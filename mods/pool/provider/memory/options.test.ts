// The option laws hold on a table whose entry is the provider's own schema:
// the shape the catalog's table takes once each provider's data.ts holds the
// schema its host side reads by (today a second schema reads it).
import { Schema } from "effect"
import { optionLaws } from "../laws.ts"

const Count = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)))
const OWN = Schema.Union([
  Schema.Literal(false),
  Schema.Struct({
    profile: Schema.optionalKey(Schema.String),
    stateFile: Schema.optionalKey(Schema.String),
    auth: Schema.optionalKey(Schema.Literals(["personal", "business"])),
    geminiCap: Schema.optionalKey(Schema.Struct({ perAgent: Count, fleet: Count })),
  }),
])

optionLaws("a table of a provider's own schema", () => ({ antigravity: Schema.optionalKey(OWN) }))
