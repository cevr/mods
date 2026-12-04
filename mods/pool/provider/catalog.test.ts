import { describe, expect, it } from "bun:test"
import { flaws } from "./domain.ts"
import { DEFAULTS, OPTION_FIELDS, PROVIDERS, REPORT_FIELDS, REPORT_METHODS } from "./catalog.ts"
import { optionLaws, storedLaws } from "./laws.ts"

storedLaws("the catalog", () => ({
  providers: PROVIDERS,
  defaults: DEFAULTS,
  methods: Object.keys(REPORT_METHODS),
  fields: Object.keys(REPORT_FIELDS),
  options: Object.keys(OPTION_FIELDS),
}))

optionLaws("the catalog's options", () => OPTION_FIELDS)

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

describe("the catalog's wire tables", () => {
  it("keys each by the reporting provider's literal id, not a string", () => {
    const methods: Equals<keyof typeof REPORT_METHODS, "antigravity"> = true
    const fields: Equals<keyof typeof REPORT_FIELDS, "antigravity"> = true
    const options: Equals<keyof typeof OPTION_FIELDS, "antigravity"> = true
    expect([methods, fields, options]).toEqual([true, true, true])
  })
})

describe("the catalog's providers", () => {
  it("are sound data", () => {
    expect(flaws(PROVIDERS)).toEqual([])
  })
})
