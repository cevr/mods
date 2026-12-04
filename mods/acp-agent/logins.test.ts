import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { USAGE_SAMPLE as sample } from "./memory/usage-sample.ts"
import { type Login, readUsage, reportLines } from "./logins.ts"

// The sample is agy 1.5.21's `agy -p /usage --output-format json`, as recorded on 2026-12-01 (it names no account).
const WEEK_RESET = Date.parse("2026-12-08T17:44:39Z")
const NOW = Date.parse("2026-12-02T17:44:39Z")

const login = (label: string, change: Partial<Login> = {}): Login => ({
  label,
  signedOut: false,
  unavailable: Option.none(),
  reading: Option.none(),
  notRead: Option.none(),
  exhaustedUntil: Option.none(),
  running: 0,
  ...change,
})


describe("agy logins", () => {
  test("/usage's answer reads as each group's weekly and 5-hour share used, a disabled window left out", () => {
    const windows = Option.getOrThrow(readUsage(sample))
    expect(windows.map((window) => [window.group, window.span, Math.round(window.used * 100), window.resetAt])).toEqual([
      ["Gemini Models", "weekly", 3, WEEK_RESET],
      ["Gemini Models", "5h", 8, Date.parse("2026-12-01T22:44:39Z")],
      ["Claude and GPT models", "weekly", 100, Date.parse("2026-12-02T01:22:25Z")],
    ])
  })

  test("an answer that does not read is not read, never 0%", () => {
    expect([readUsage("Error: authentication required"), readUsage('{"status":"ERROR","error":"authentication failed"}')]).toEqual([Option.none(), Option.none()])
  })

  test("a login that needs a sign-in is held with the command to sign it in, and its usage reads not read", () => {
    expect(reportLines([login("main", { signedOut: true, notRead: Option.some("the login needs a sign-in") })], NOW)).toEqual([
      "agy / main · held: needs a sign-in (bun cmd/pool/signin.ts agy:main)",
      "  usage not read: the login needs a sign-in",
    ])
  })
})
