// The start gate for agy panes and workers:
// - limited group (a pane's limit, from own host or peer, with or without reset) -> held with finite retryAt
// - unknown/absent window or stale peer -> never blocks by itself
// - Gemini: admitted while the agents RUNNING across hosts (the fleet's busy set: own plus each peer's last report
//   while it is within BUSY_FRESH_MS) are fewer than the agy logins' width; held "width" at it, with each login's words
// - no agy login read here -> Gemini held, saying how to add one
// - Claude/GPT is not held by the Gemini width
// - gate always answers Admitted ("start") or Held ("hold until <finite time>")
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { BUSY_FRESH_MS } from "../fleet.ts"
import { fromReport, fromStalePeer, mergeAll, mergeRecords } from "./fleet.ts"
import { checkStartGate, gateText, geminiStartProvider, isGeminiStart, WIDTH_RECHECK_MS } from "./gate.ts"
import type { LoginWidth } from "./logins.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const NOW = Date.parse("2026-11-25T02:00:00Z")

const roomyMerged = fromReport(
  {
    host: "mac",
    at: NOW - MINUTE,
    readableSignIn: true,
    limits: [],
    reading: {
      at: NOW - MINUTE,
      host: "mac",
      windows: [
        { group: "gemini", label: "Gemini", span: "5h", used: 0.2, resetAt: NOW + 3 * HOUR },
        { group: "gemini", label: "Gemini", span: "7d", used: 0.3, resetAt: NOW + 48 * HOUR },
        { group: "claude-gpt", label: "Claude & GPT (shared)", span: "5h", used: 0.1, resetAt: NOW + 3 * HOUR },
        { group: "claude-gpt", label: "Claude & GPT (shared)", span: "7d", used: 0.2, resetAt: NOW + 48 * HOUR },
      ],
    },
  },
  NOW,
)

/** Logins admitting `widths` each. */
const loginsOf = (...widths: ReadonlyArray<number>): Option.Option<ReadonlyArray<LoginWidth>> => Option.some(widths.map((width, index) => ({ label: `l${index}`, width, text: `l${index} ${width}: words` })))
const WIDE = loginsOf(50)

describe("the Antigravity start gate", () => {
  test("a Gemini start token is told from any other", () => {
    expect(isGeminiStart(geminiStartProvider())).toBe(true)
    expect(isGeminiStart(geminiStartProvider("implementor"))).toBe(true)
    expect(isGeminiStart("anthropic")).toBe(false)
  })

  test("limited group holds both start and resume with the finite reset time (from peer or local)", () => {
    const resetAt = NOW + 68 * MINUTE
    const peerLimit = fromReport(
      {
        host: "workbox",
        at: NOW,
        readableSignIn: false,
        limits: [{ group: "gemini", seenAt: NOW, resetAt, host: "workbox", key: "id:err-1" }],
      },
      NOW,
    )
    const merged = mergeRecords(roomyMerged, peerLimit)
    for (const resume of [false, true]) {
      const decision = checkStartGate({
        merged,
        ownBusy: [],
        peerBusy: [],
        logins: WIDE,
        now: NOW,
        query: { model: "google/gemini-3-pro", resume },
      })
      expect(decision._tag).toBe("Held")
      if (decision._tag === "Held") {
        expect(decision.why).toBe("limited")
        expect(decision.retryAt).toBe(resetAt)
        expect(Number.isFinite(decision.retryAt)).toBe(true)
      }
    }
    // Claude/GPT is unaffected by Gemini's limit
    const claude = checkStartGate({
      merged,
      ownBusy: [],
      peerBusy: [],
      logins: WIDE,
      now: NOW,
      query: { model: "anthropic/claude-opus-4-6" },
    })
    expect(claude._tag).toBe("Admitted")
  })

  test("a limit with no reset time still holds with a finite retryAt > now", () => {
    const silentLimit = fromReport(
      {
        host: "workbox",
        at: NOW,
        readableSignIn: false,
        limits: [{ group: "claude-gpt", seenAt: NOW, host: "workbox" }],
      },
      NOW,
    )
    const decision = checkStartGate({
      merged: mergeRecords(roomyMerged, silentLimit),
      ownBusy: [],
      peerBusy: [],
      logins: WIDE,
      now: NOW,
      query: { model: "claude-opus-4-6" },
    })
    expect(decision._tag).toBe("Held")
    if (decision._tag === "Held") {
      expect(decision.why).toBe("limited")
      expect(Number.isFinite(decision.retryAt)).toBe(true)
      expect(decision.retryAt).toBeGreaterThan(NOW)
    }
  })

  test("unknown/absent windows and stale peers never block a start by themselves", () => {
    const partial = fromReport(
      {
        host: "mac",
        at: NOW - MINUTE,
        readableSignIn: true,
        limits: [],
        reading: {
          at: NOW - MINUTE,
          host: "mac",
          windows: [{ group: "gemini", label: "Gemini", span: "5h", used: 0.2, resetAt: NOW + 3 * HOUR }],
        },
      },
      NOW,
    )
    const withStale = mergeAll([partial, fromStalePeer({ host: "workbox", since: NOW - 5 * MINUTE, message: "ssh timed out" })])
    const decision = checkStartGate({
      merged: withStale,
      ownBusy: [],
      peerBusy: [],
      logins: WIDE,
      now: NOW,
      query: { model: "gemini-3-pro" },
    })
    expect(decision._tag).toBe("Admitted")
    if (decision._tag === "Admitted") expect(decision.measured).toBe(false)
  })

  test("a Gemini start is admitted while fewer agents run across hosts than the logins admit, and held at it", () => {
    const starts = (agent: string, count: number) => Array.from({ length: count }, () => geminiStartProvider(agent))
    const logins = loginsOf(1, 0, 2)
    const peerBusy = [{ host: "workbox", busy: [...starts("worker", 1), "openai"], seenAt: NOW - 2 * MINUTE }]
    const admitted = checkStartGate({ merged: roomyMerged, ownBusy: [...starts("implementor", 1), "anthropic"], peerBusy, logins, now: NOW, query: { model: "gemini-3-pro", agent: "implementor" } })
    expect(admitted._tag).toBe("Admitted")
    if (admitted._tag === "Admitted") expect([admitted.geminiFleetCount, admitted.geminiAgentCount]).toEqual([2, 1])
    const held = checkStartGate({ merged: roomyMerged, ownBusy: starts("implementor", 2), peerBusy, logins, now: NOW, query: { model: "gemini-3-pro", agent: "planner" } })
    expect(held._tag).toBe("Held")
    if (held._tag === "Held") {
      expect(held.why).toBe("width")
      expect(held.retryAt).toBe(NOW + WIDTH_RECHECK_MS)
      expect(held.reason).toContain("gemini: 3 running across hosts, the agy logins admit 3 now (l0 1: words; l1 0: words; l2 2: words)")
      expect(gateText(held)).toContain("held (gemini)")
    }
    // Claude/GPT is not held by the Gemini width.
    expect(checkStartGate({ merged: roomyMerged, ownBusy: starts("implementor", 5), peerBusy, logins, now: NOW, query: { model: "claude-opus-4-6" } })._tag).toBe("Admitted")
  })

  test("with no agy login on the host Antigravity is not tracked: a Gemini start runs unpaced, however many run", () => {
    const busy = Array.from({ length: 30 }, () => geminiStartProvider("worker"))
    const admitted = checkStartGate({ merged: roomyMerged, ownBusy: busy, peerBusy: [], logins: Option.none(), now: NOW, query: { model: "gemini-3-pro" } })
    expect(admitted._tag).toBe("Admitted")
  })

  test("a host with logins all held admits no Gemini start", () => {
    expect(checkStartGate({ merged: roomyMerged, ownBusy: [], peerBusy: [], logins: loginsOf(0, 0), now: NOW, query: { model: "gemini-3-pro" } })._tag).toBe("Held")
  })

  test("a stale peer's running agents count until its report is older than BUSY_FRESH_MS", () => {
    const busy = Array.from({ length: 3 }, () => geminiStartProvider("worker"))
    const at = (seenAt: number) =>
      checkStartGate({
        merged: mergeRecords(roomyMerged, fromStalePeer({ host: "workbox", since: seenAt, seenAt, message: "ssh timeout" })),
        ownBusy: [],
        peerBusy: [{ host: "workbox", busy, seenAt }],
        logins: loginsOf(3),
        now: NOW,
        query: { model: "gemini-3-pro" },
      })._tag
    expect(at(NOW - (BUSY_FRESH_MS - MINUTE))).toBe("Held")
    expect(at(NOW - BUSY_FRESH_MS - 1)).toBe("Admitted")
  })
})
