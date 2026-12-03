// A kept reading of each provider maps to a Usage and back unchanged, but for
// the fields a Usage has no place for (OUTSIDE_USAGE): readings from each
// provider's own reader where the pool has it, else in the shape its reader keeps.
import { describe, expect, test } from "bun:test"
import { DateTime, Option, Schema } from "effect"
import { fromUsage as chatgptUsage, fromHeaders as chatgptHeaders, fromFrame as chatgptFrame } from "../chatgpt/usage.ts"
import { fromUsage as goUsage } from "../go-meters.ts"
import type { QuotaReading } from "../quota.ts"
import { OUTSIDE_USAGE, spentLimit, toReading, toUsage, usageOf } from "./adapt.ts"
import { Usage } from "./domain.ts"

const now = Date.parse("2026-12-03T12:00:00Z")
const HOUR = 3_600_000
const printed = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at))

const outside = (reading: QuotaReading): QuotaReading => {
  const { status: _status, usage: _usage, ...rest } = reading
  return rest
}

const kept: ReadonlyArray<readonly [string, QuotaReading]> = [
  ["Claude's headers", { at: now, status: "allowed_warning", windows: [{ name: "5h", utilization: 0.4, resetAt: now + HOUR }, { name: "7d", utilization: 0.2, resetAt: now + 50 * HOUR }] }],
  [
    "Claude's usage endpoint, its model's week, its resets and an absent window",
    {
      at: now,
      usage: { at: now, samples: 2 },
      absent: [{ name: "5h", at: now }],
      unrecognised: ["seven_day_sonnet"],
      windows: [{ name: "7d", utilization: 0.5, resetAt: now + 30 * HOUR }, { name: "7d:Fable", utilization: 0.3, resetAt: now + 30 * HOUR, ofWeekly: 0.5, weeklyUsed: 0.1 }],
      resets: { available: 1, nextExpiresAt: now + 90 * HOUR, credits: [{ id: "grant-1", count: 1, usable: true, clears: ["five_hour"], kind: "session", requiresLimit: true }] },
    },
  ],
  ["Claude refused", { at: now, status: "rejected", windows: [{ name: "5h", utilization: 1, resetAt: now + HOUR }], refusal: { kind: "usage-limit", until: now + HOUR } }],
  ["a window carried from an older reading", { at: now, windows: [{ name: "7d", utilization: 0.6, resetAt: now + HOUR, at: now - HOUR }] }],
  [
    "ChatGPT's usage endpoint",
    Option.getOrThrow(Option.fromUndefinedOr(chatgptUsage({
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 40, limit_window_seconds: 18_000, reset_at: now / 1000 + 3600 },
        secondary_window: { used_percent: 10, limit_window_seconds: 604_800, reset_at: now / 1000 + 86_400 },
      },
      rate_limit_reset_credits: { available_count: 2 },
    }, now))),
  ],
  [
    "ChatGPT's headers at the limit",
    Option.getOrThrow(Option.fromUndefinedOr(chatgptHeaders((name) => Option.getOrNull(Option.fromUndefinedOr(new Map([["x-codex-primary-used-percent", "100"], ["x-codex-primary-window-minutes", "300"], ["x-codex-primary-reset-at", String(now / 1000 + 60)]]).get(name))), now))),
  ],
  [
    "a Codex frame",
    Option.getOrThrow(Option.fromUndefinedOr(chatgptFrame(printed({ type: "codex.rate_limits", rate_limits: { primary: { used_percent: 5, window_minutes: 300, reset_at: now / 1000 + 10 } } }), now))),
  ],
  [
    "OpenCode Go's three meters, one limited",
    Option.getOrThrow(goUsage({ usage: {
      rolling: { status: "ok", percent: 20, resetsAt: iso(now + HOUR) },
      weekly: { status: "rate-limited", percent: 100, resetsAt: iso(now + 40 * HOUR) },
      monthly: { status: "ok", percent: 55, resetsAt: iso(now + 400 * HOUR) },
    } }, now)),
  ],
]

describe("a kept reading maps to a Usage and back", () => {
  for (const [name, reading] of kept)
    test(name, () => {
      const usage = toUsage(reading)
      expect(Schema.decodeUnknownSync(Usage)(usage)).toEqual(usage)
      expect(usage.windows.length).toBe(reading.windows.length)
      expect(toReading(usage)).toEqual(outside(reading))
      expect(toUsage(toReading(usage))).toEqual(usage)
    })

  test("what a Usage has no place for is exactly the provider's word on the account and the usage endpoint's evidence", () => {
    const lost = new Set(kept.flatMap(([, reading]) => {
      const back = new Map(Object.entries(toReading(toUsage(reading))))
      return Object.entries(reading).filter(([field, value]) => !Bun.deepEquals(back.get(field), value)).map(([field]) => field)
    }))
    expect([...lost].sort()).toEqual([...OUTSIDE_USAGE])
  })

  test("a window or absence named by no key a span has is left out", () => {
    const usage = toUsage({ at: now, absent: [{ name: "weird", at: now }], windows: [{ name: "five_hour", utilization: 0.1 }, { name: "5h", utilization: 0.2 }] })
    expect(usage.windows.map((window) => window.used)).toEqual([0.2])
    expect(usage.absent).toEqual([])
  })
})

describe("a usage's limit", () => {
  test("is the reading's refusal, of the whole account", () => {
    expect(usageOf({ at: now, windows: [], refusal: { kind: "rate-limit", until: now + 5 } }).limit).toEqual({ kind: "rate-limit", scope: "account", until: now + 5 })
  })

  test("else its spent windows: until the last of their resets, on the model when only one model's window is spent", () => {
    expect(usageOf({ at: now, windows: [{ name: "5h", utilization: 1, resetAt: now + HOUR }, { name: "7d", utilization: 1, resetAt: now + 9 * HOUR }] }).limit).toEqual({ kind: "usage-limit", scope: "account", until: now + 9 * HOUR })
    expect(usageOf({ at: now, windows: [{ name: "7d:Fable", utilization: 1, resetAt: now + HOUR }] }).limit).toEqual({ kind: "usage-limit", scope: "model", model: "Fable", until: now + HOUR })
    expect(spentLimit(toUsage({ at: now, windows: [{ name: "5h", utilization: 0.9 }] }))).toEqual(Option.none())
  })
})
