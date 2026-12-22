// The compaction-window replay (scripts/compaction-window.ts) against a direct sum of each request's and compaction's
// cost, over generated sessions; and, on a fleet of the measured shape, the roles' window against the roots'.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { ROLE_WINDOW, WINDOW } from "../mods/orchestrate/compaction.ts"
import type { LedgerLine } from "../mods/cache/request-log.ts"
import { breakEven, render, replay, sessionsOf } from "./compaction-window.ts"

const MODEL = "anthropic/claude-opus-5-5"
const CAUSES = ["hit", "expired"] as const
const LIFETIMES = [300_000, 3_600_000]
/** Opus's write prices by lifetime, USD per million tokens. */
const WRITES = new Map([[300_000, 5], [3_600_000, 8]])

/** A seeded draw in [0, 1) (mulberry32). */
const drawer = (seed: number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

const line = (sessionID: string, at: number, prompt: number, cause: LedgerLine["cause"], ttlMs = 300_000): LedgerLine => ({
  at, host: "h", sessionID, kind: "primary", agent: "implementor", model: MODEL, ttlMs, prompt, read: 0, write: 0, cause,
})

interface Fleet {
  readonly sessions: number
  /** The mean number of requests a session makes. */
  readonly requests: number
  /** The mean growth of a request. */
  readonly step: number
  readonly first: number
  /** Where the sessions themselves compacted, to 65k. */
  readonly real: number
}
/** A fleet's sessions as the ledger holds them. Lengths are exponential, as measured: most short, a tenth over twice the mean. */
const fleet = (seed: number, { sessions, requests, step, first, real }: Fleet) => {
  const draw = drawer(seed)
  return Array.from({ length: sessions }, (_, session) => {
    const lines: Array<LedgerLine> = []
    let prompt = first
    const length = Math.ceil(-Math.log(1 - draw()) * requests)
    for (let request = 0; request < length; request += 1) {
      const cause = CAUSES[Number(request > 0 && draw() < 0.004)] ?? "hit"
      lines.push(line(`s${session}`, 1_000 * request, prompt, cause, LIFETIMES[Number(draw() < 0.5)]))
      prompt += Math.round(step * 2 * draw())
      if (prompt > real) prompt = 65_000
    }
    return lines
  })
}

/** Opus's cost of `sessions` in USD, summed request by request in millionths of a dollar: 0.2 a token read, 5 or 8 written, 20 of output. */
const directSum = (sessions: ReadonlyArray<ReadonlyArray<LedgerLine>>, window: number, rework: number) => {
  let micro = 0
  let compactions = 0
  for (const session of sessions) {
    let context = 0
    let last = 0
    for (const { prompt, cause, ttlMs } of session) {
      if (last > 0 && prompt / last < 0.7) context += 3_000
      else if (prompt > last) context += prompt - last
      last = prompt
      if (context >= window * 0.85) {
        compactions += 1
        micro += context * 0.2 + 10_000 * 20 + (65_000 + rework) * 8
        context = 65_000 + rework
      }
      if (cause === "expired") micro += context * (WRITES.get(ttlMs) ?? 0)
      else micro += context * 0.2
    }
  }
  return { compactions, usd: micro / 1_000_000 }
}

describe("the compaction-window replay", () => {
  test("equals the direct sum over generated sessions", () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const draw = drawer(seed * 7_919)
      const sessions = fleet(seed, { sessions: 5, requests: 40 + draw() * 400, step: 500 + draw() * 6_000, first: 5_000 + draw() * 60_000, real: 150_000 + draw() * 250_000 })
      const rework = Math.round(15_000 + draw() * 30_000)
      for (const window of [200_000, ROLE_WINDOW, WINDOW]) {
        const row = replay(sessions, window, rework)
        const direct = directSum(sessions, window, rework)
        expect({ seed, window, compactions: row.compactions }).toEqual({ seed, window, compactions: direct.compactions })
        expect(row.usd).toBeCloseTo(direct.usd, 6)
      }
    }
  })

  // Implementors, 7 days to 2026-12-21: 167 requests a session (median 95, p90 375), first prompt 23k, 0.4% expired.
  // The measured rework is about 17k. At 45k the two windows tie, so a rework measured near that is a reason to go back.
  test("on a fleet of the measured shape the roles' window costs less than the roots' at 15k and 30k of rework, and within 6% at 45k", () => {
    for (let seed = 1; seed <= 10; seed += 1) {
      const sessions = fleet(seed, { sessions: 200, requests: 170, step: 2_700, first: 23_000, real: 340_000 })
      for (const rework of [15_000, 30_000]) {
        const [role, root] = [replay(sessions, ROLE_WINDOW, rework), replay(sessions, WINDOW, rework)]
        expect(role.compactions).toBeGreaterThan(root.compactions)
        expect(role.usd).toBeLessThan(root.usd)
      }
      expect(replay(sessions, ROLE_WINDOW, 45_000).usd).toBeLessThan(replay(sessions, WINDOW, 45_000).usd * 1.06)
      const even = Option.getOrThrow(breakEven(sessions))
      expect(even).toBeGreaterThan(30_000)
      expect(replay(sessions, ROLE_WINDOW, even).usd).toBeGreaterThanOrEqual(replay(sessions, WINDOW, even).usd)
    }
  })

  test("walks only the agent's primary requests since the time, in time order, and prints no login or session", () => {
    const own = [line("ses_x", 3_000, 30_000, "hit"), line("ses_x", 2_000, 20_000, "first")]
    const others: ReadonlyArray<LedgerLine> = [
      line("ses_x", 500, 10_000, "first"),
      { ...line("ses_x", 2_500, 90_000, "compaction"), kind: "compaction" },
      { ...line("ses_y", 2_500, 90_000, "hit"), agent: "orchestrator" },
    ]
    const sessions = sessionsOf([...own, ...others].map((each) => ({ ...each, login: "cred_secret" })), "implementor", 1_000)
    expect(sessions.map((session) => session.map((each) => each.at))).toEqual([[2_000, 3_000]])
    const table = render(sessions, "implementor", 15_000)
    expect(table).toContain("implementor: 1 sessions, 2 requests")
    expect(table).not.toMatch(/cred_secret|ses_x/)
  })
})
