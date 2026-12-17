// The pure lineage helpers: a box name's format and parse round-trip, so list() alone rebuilds the tree, and the
// create credential is selected by role (orchestrators only, never leaf workers). Green now: no service needed.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { boxNameOf, CREATE_CREDENTIAL, formatBoxName, parseBoxName, ROOT_HOST, secretName, secretsForRole, type Lineage } from "./instabox.ts"

const ALPHABET = "abcXYZ019 ./-_~é"

const seeded = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 4_294_967_296
  }
}

const randomText = (random: () => number, maxLength: number): string => {
  const length = 1 + Math.floor(random() * maxLength)
  let text = ""
  for (let index = 0; index < length; index++) {
    const at = Math.floor(random() * ALPHABET.length)
    text += ALPHABET.charAt(at)
  }
  return text
}

describe("box lineage names", () => {
  test("formatBoxName and parseBoxName round-trip over random lineages", () => {
    const random = seeded(20261217)
    for (let index = 0; index < 500; index++) {
      const lineage: Lineage = { root: randomText(random, 12), parent: randomText(random, 12), session: randomText(random, 16) }
      const name = formatBoxName(lineage)
      expect(name.startsWith("box-")).toBe(true)
      expect(Option.getOrNull(parseBoxName(name))).toEqual(lineage)
      expect(boxNameOf(lineage.session, lineage.parent, lineage.root)).toBe(name)
    }
  })

  test("parseBoxName refuses names not made by formatBoxName", () => {
    const bad = ["", "box-", "box-zz", "box-61.62", "box-61.62.63.64", "box-6.62.63", "box-zz.62.63", "box-.62.63", "box-61..63", "box-61.62.63 ", "BOX-61.62.63"]
    for (const name of bad) expect(Option.isNone(parseBoxName(name))).toBe(true)
  })

  test("boxNameOf defaults to the root host as root and parent", () => {
    expect(boxNameOf("ses_a")).toBe(formatBoxName({ root: ROOT_HOST, parent: ROOT_HOST, session: "ses_a" }))
  })

  test("the create credential is selected by role: orchestrators only", () => {
    const gh = secretName("GH_TOKEN")
    const worker = secretsForRole("worker", [CREATE_CREDENTIAL, gh, gh])
    expect(worker).toEqual([gh])
    const orchestrator = secretsForRole("orchestrator", [gh, gh])
    expect(orchestrator).toEqual([CREATE_CREDENTIAL, gh])
    expect(secretsForRole("orchestrator", [CREATE_CREDENTIAL])).toEqual([CREATE_CREDENTIAL])
    expect(secretsForRole("worker", [])).toEqual([])
  })
})
