// An orchestrator's force on an agy start (owner, Dec 20, q486: "Force those"): a start or resume its orchestrator
// forced passes an agy login's width where the width is 0 only because of the WEEK's pace line, as a pooled
// provider's forced start passes the week's even line (pace.ts FORCED_WEEK). It never passes a sign-in, a read the
// login has no evidence for, the five hours' hold line, the week's hold line or a limit a pane printed. The gate reads
// the force from the pool's fleet record of forced runs (fleet.ts ForcedRun, session -> pool), by the start's session.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { FORCED_WEEK } from "../pace.ts"
import { familyOf, type Tokens } from "../provider/domain.ts"
import { PROVIDER } from "./data.ts"
import { fromReport, mergeRecords } from "./fleet.ts"
import { checkStartGate, forcedSession, GateDecision } from "./gate.ts"
import { afterRead, LoginRead, type LoginSeen, loginWidth } from "./logins.ts"
import { availableLine, AgyQuote } from "./wiring.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const T0 = Date.parse("2026-12-02T12:00:00Z")
/** Two days into the week: its even line stands near 30%. */
const WEEK_RESET = T0 + 5 * DAY
const FAMILY = familyOf([PROVIDER], "gemini-4-neon")
const SESSION = { [FAMILY]: { input: 20_000, cacheWrite: 0, cacheRead: 15_000, output: 1_400 } } satisfies Readonly<Record<string, Tokens>>

const fresh = (label = "main"): LoginSeen => ({ label, history: [], last: Option.none(), failedSince: Option.none() })
const readAt = (seen: LoginSeen, at: number, used7: number, used5: number) =>
  afterRead(seen, at, LoginRead.cases.Read.make({ windows: [
    { group: "gemini", label: "Gemini Models", span: "7d", used: used7 / 100, resetAt: WEEK_RESET },
    { group: "gemini", label: "Gemini Models", span: "5h", used: used5 / 100, resetAt: T0 + 4 * HOUR },
  ] }))
const widthAt = (seen: LoginSeen, now = T0) => loginWidth({ seen, spends: [], start: SESSION, now })
const forcedOf = (seen: LoginSeen, now = T0) => {
  const login = widthAt(seen, now)
  return login.forced ?? login.width
}

describe("an agy login's width under its orchestrator's force", () => {
  test("past the week's even line a login admits none; forced, it admits what the week's hold line leaves", () => {
    const past = readAt(fresh(), T0, 60, 10)
    expect(widthAt(past).width).toBe(0)
    expect(forcedOf(past)).toBeGreaterThanOrEqual(1)
  })

  test("the force passes nothing else: the five hours' hold line, the week's hold line, a sign-in, a reading too old", () => {
    expect(forcedOf(readAt(fresh(), T0, 60, 95))).toBe(0)
    expect(forcedOf(readAt(fresh(), T0, 99.5, 10))).toBe(0)
    expect(forcedOf(afterRead(fresh(), T0, LoginRead.cases.SignedOut.make({})))).toBe(0)
    expect(forcedOf(fresh())).toBe(0)
    expect(forcedOf(readAt(fresh(), T0, 60, 10), T0 + 2 * HOUR)).toBe(0)
  })
})

const roomy = fromReport({ host: "mac", at: T0 - MINUTE, readableSignIn: true, limits: [] }, T0)
const pastLine = [widthAt(readAt(fresh("main"), T0, 60, 10))]

describe("the agy start gate under its orchestrator's force", () => {
  test("a forced start passes a width that is 0 only for the week's line, and its words say the force as FORCED_WEEK does", () => {
    const unforced = checkStartGate({ merged: roomy, ownBusy: [], peerBusy: [], logins: Option.some(pastLine), now: T0, query: { model: "gemini-4-neon" } })
    expect(unforced._tag).toBe("Held")
    const forced = checkStartGate({ merged: roomy, ownBusy: [], peerBusy: [], logins: Option.some(pastLine), now: T0, query: { model: "gemini-4-neon" }, forced: true })
    expect(forced._tag).toBe("Admitted")
    const words = Option.getOrElse(GateDecision.match(forced, { Admitted: (each) => Option.fromUndefinedOr(each.forced), Held: () => Option.none<string>() }), () => "")
    expect(words).toContain(FORCED_WEEK)
    expect(words).toContain("the agy logins admit 0 now")
  })

  test("a forced start is still held by a five hours' hold, a sign-in and a limit a pane printed", () => {
    for (const seen of [readAt(fresh(), T0, 60, 95), afterRead(fresh(), T0, LoginRead.cases.SignedOut.make({}))]) {
      const held = checkStartGate({ merged: roomy, ownBusy: [], peerBusy: [], logins: Option.some([widthAt(seen)]), now: T0, query: { model: "gemini-4-neon" }, forced: true })
      expect(held._tag).toBe("Held")
    }
    const limited = mergeRecords(roomy, fromReport({ host: "peer", at: T0, readableSignIn: false, limits: [{ group: "gemini", seenAt: T0, resetAt: T0 + HOUR, host: "peer", key: "id:err-1" }] }, T0))
    const held = checkStartGate({ merged: limited, ownBusy: [], peerBusy: [], logins: Option.some(pastLine), now: T0, query: { model: "gemini-4-neon" }, forced: true })
    expect(held._tag === "Held" && held.why).toBe("limited")
  })

  test("the gate reads a start's force from the fleet's forced runs: its own session's run forced on Antigravity alone", () => {
    const forced = Option.some({ ses_kid: "antigravity", ses_go: "opencode-go" })
    expect(forcedSession(forced, Option.some("ses_kid"))).toBe(true)
    expect(forcedSession(forced, Option.some("ses_go"))).toBe(false)
    expect(forcedSession(forced, Option.some("ses_other"))).toBe(false)
    expect(forcedSession(forced, Option.none())).toBe(false)
    expect(forcedSession(Option.none(), Option.some("ses_kid"))).toBe(false)
  })
})

describe("a Gemini hold says why", () => {
  test("a width hold names, for each window, what one start is worth and the room under its line", () => {
    const held = checkStartGate({ merged: roomy, ownBusy: [], peerBusy: [], logins: Option.some(pastLine), now: T0, query: { model: "gemini-4-neon" } })
    expect(held._tag === "Held" && held.reason).toMatch(/the agy logins admit 0 now \(main 0: 5h:gemini \d+% \(line \d+%; [^)]*points of room\), resets [^)]*, 7d:gemini \d+% \(line \d+%; [^)]*points of room\), resets [^)]*\)/u)
  })

  test("pool_available never says 0 of 0 starts fit without what a start is worth and the room", () => {
    const decision = checkStartGate({ merged: roomy, ownBusy: [], peerBusy: [], logins: Option.some(pastLine), now: T0, query: { model: "gemini-4-neon" } })
    const line = availableLine(Option.some({ quote: AgyQuote.cases.Held.make({ reason: "every open agy login is ahead of its even weekly pace", until: T0 + HOUR }), labels: ["main"] }), Option.some({ decision, logins: Option.some(pastLine) })).lines[0]
    expect(line).toContain("0 of 0 starts fit")
    expect(line).toMatch(/0 of 0 starts fit, 0 running \([^)]*points of room/u)
    expect(line).not.toContain("main")
  })
})
