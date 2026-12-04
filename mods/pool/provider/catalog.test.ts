import { describe, expect, it } from "bun:test"
import { flaws } from "./domain.ts"
import { DEFAULTS, OPTION_FIELDS, PROVIDERS, REPORT_FIELDS, REPORT_METHODS } from "./catalog.ts"
import { storedLaws } from "./laws.ts"

storedLaws("the catalog", () => ({
  providers: PROVIDERS,
  defaults: DEFAULTS,
  methods: Object.keys(REPORT_METHODS),
  fields: Object.keys(REPORT_FIELDS),
  options: Object.keys(OPTION_FIELDS),
}))

describe("the catalog's providers", () => {
  it("are sound data", () => {
    expect(flaws(PROVIDERS)).toEqual([])
  })
})
