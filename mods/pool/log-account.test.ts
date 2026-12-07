import { describe, expect, test } from "bun:test"
import { logAccount, scrubLogText } from "./log-account.ts"

describe("logAccount", () => {
  test("produces a short stable hash that never contains the input label or email", () => {
    const goTag = logAccount("cred_01abc")
    const storeTag = logAccount("store:vfy-claude-label-alpha")
    const emailTag = logAccount("store:owner@example.invalid")

    expect(goTag).toMatch(/^acct:[0-9a-f]{12}$/)
    expect(goTag).toBe(logAccount("cred_01abc"))
    expect(storeTag).toMatch(/^acct:[0-9a-f]{12}$/)
    expect(storeTag).not.toContain("vfy-claude-label-alpha")
    expect(storeTag).not.toContain("store:")
    expect(emailTag).not.toContain("owner@example.invalid")
    expect(goTag).not.toBe(storeTag)
  })
})

describe("scrubLogText", () => {
  test("replaces quoted and unquoted labels, slot ids, and emails without corrupting short words", () => {
    const alphaTag = logAccount("store:alpha-label")
    const oneTag = logAccount("cred_one")

    expect(
      scrubLogText('The store account "alpha-label" could not refresh (400).', [
        { credentialID: "store:alpha-label", label: "alpha-label" },
      ]),
    ).toBe(`The store account ${alphaTag} could not refresh (400).`)

    expect(
      scrubLogText("every pool account needs a new sign-in (store:alpha-label, gent:beta-label) for owner@example.invalid", []),
    ).toBe(`every pool account needs a new sign-in (${alphaTag}, ${logAccount("gent:beta-label")}) for a login`)

    expect(
      scrubLogText("a claim sent on a at 12:00 PM EST; a: it would not free the account", [
        { credentialID: "cred_one", label: "a" },
      ]),
    ).toBe(`a claim sent on ${oneTag} at 12:00 PM EST; ${oneTag}: it would not free the account`)
  })
})
