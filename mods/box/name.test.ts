// The pure lineage helpers: a box name fits instabox's name rule for any ids, two lineages never share a name, and the
// lineage round-trips through what a listed box shows (its name and metadata), so a box whose record is lost is still
// known as ours; the create credential is selected by role (orchestrators only, never leaf workers).
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { BOX_NAME_RULE, boxNameOf, CREATE_CREDENTIAL, formatBoxName, lineageOf, METADATA, metadataOf, ROOT_HOST, secretName, secretsForRole, type Lineage } from "./instabox.ts"
import { sha256Hex } from "./sha256.ts"

const ALPHABET = "abcXYZ019 ./-_~é✓\u0000"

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
  test("for any ids the name fits instabox's rule, two lineages never share one, and the lineage round-trips through a listed box", () => {
    const random = seeded(20261218)
    const names = new Map<string, string>()
    // Real ids (ses_ and 26 base62), and arbitrary text up to 300 characters, the separator included.
    const lineages: Array<Lineage> = [{ root: ROOT_HOST, parent: ROOT_HOST, session: "ses_2f8a7c1e3ffeX9qLmZt0aBcDeF" }, { root: "", parent: "", session: "" }]
    for (let index = 0; index < 2000; index++) lineages.push({ root: randomText(random, 40), parent: randomText(random, 80), session: randomText(random, 300) })
    for (const lineage of lineages) {
      const name = formatBoxName(lineage)
      expect(name).toMatch(BOX_NAME_RULE)
      expect(name.length).toBeLessThanOrEqual(63)
      expect(boxNameOf(lineage.session, lineage.parent, lineage.root)).toBe(name)
      const key = [lineage.root, lineage.parent, lineage.session].join("\u0000")
      const seen = Option.fromUndefinedOr(names.get(name))
      expect(Option.getOrElse(seen, () => key)).toBe(key)
      names.set(name, key)
      expect(lineageOf({ name, state: "ready", metadata: metadataOf(lineage) })).toEqual(Option.some(lineage))
    }
    // Fields that differ only in where the separator falls still name different boxes.
    expect(formatBoxName({ root: "a", parent: "b", session: "c" })).not.toBe(formatBoxName({ root: "a", parent: "", session: "b\u0000c" }))
  })

  test("a listed box is ours only when its metadata's lineage names it: other boxes, renamed ones and edited metadata are not", () => {
    const lineage: Lineage = { root: "h0", parent: ROOT_HOST, session: "ses_a" }
    const name = formatBoxName(lineage)
    expect(Option.isNone(lineageOf({ name, state: "ready" }))).toBe(true)
    expect(Option.isNone(lineageOf({ name: "ergo-like-box", state: "ready", metadata: metadataOf(lineage) }))).toBe(true)
    expect(Option.isNone(lineageOf({ name, state: "ready", metadata: { ...metadataOf(lineage), [METADATA.session]: "ses_b" } }))).toBe(true)
    const { [METADATA.parent]: _dropped, ...partial } = metadataOf(lineage)
    expect(Option.isNone(lineageOf({ name, state: "ready", metadata: partial }))).toBe(true)
  })

  test("the digest is SHA-256", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    expect(sha256Hex("a".repeat(1000))).toBe("41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3")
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
