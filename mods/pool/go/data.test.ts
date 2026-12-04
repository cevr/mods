// OpenCode Go's data: a family is a price class. Worth learns one rate per
// family and weighs a spend by its family alone, so a family whose models'
// input prices are far apart weighs a cheap model as its dear sibling.
import { describe, expect, test } from "bun:test"
import { PROVIDERS } from "../provider/catalog.ts"
import { familyOf, flaws } from "../provider/domain.ts"
import { PROVIDER } from "./data.ts"

const rows = Object.entries(PROVIDER.models?.prices ?? {})
const families = Map.groupBy(rows, ([id]) => familyOf(PROVIDERS, id))

describe("OpenCode Go families", () => {
  test("no family spans more than 2 times in input price", () => {
    const spans = [...families].map(([family, members]) => ({ family, span: Math.max(...members.map(([, price]) => price[0])) / Math.min(...members.map(([, price]) => price[0])) }))
    expect(spans.filter(({ span }) => span > 2)).toEqual([])
  })

  test("every model has a family by the pattern, named as a word, and the catalog has no flaw", () => {
    expect(rows.length).toBe(21)
    expect([...families.keys()].filter((family) => !/^[a-z]+\d*$/.test(family))).toEqual([])
    expect(flaws(PROVIDERS)).toEqual([])
  })

  test("a cheap tier is its own class, a flagship keeps its maker's name", () => {
    expect(["deepseek-v4.1-flash", "glm-5.3-flash", "qwen3.8-flash", "minimax-m3.1-flash", "mimo-v2.6-flash", "qwen3.7-plus", "glm-5.3", "kimi-k3", "kimi-k2.7-code", "hy3", "hy4"].map((id) => familyOf(PROVIDERS, id)))
      .toEqual(["flash", "flash", "flash", "flash", "flash", "plus", "glm", "kimi", "code", "hy3", "hy4"])
  })
})
