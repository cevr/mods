// What a Claude response's refusal holds, from its status and headers: the
// reader moved here from quota.ts (its cases moved unchanged).
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { refusalScope, untilOf } from "./limit.ts"

describe("refusalScope", () => {
  const of = (headers: Record<string, string>) => (name: string) => Option.fromUndefinedOr(headers[name])
  const rejected = { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-representative-claim": "five_hour" }
  test("holds the login for a 401, or a 429 on the account's own spent window", () => {
    expect(refusalScope(401, of({}))).toBe("account")
    expect(refusalScope(429, of(rejected))).toBe("account")
    expect(refusalScope(429, of({ ...rejected, "anthropic-ratelimit-unified-5h-utilization": "1" }))).toBe("account")
  })
  test("holds the model alone for a 429 the account's status does not explain", () => {
    expect(refusalScope(429, of({}))).toBe("model")
    expect(refusalScope(429, of({ "anthropic-ratelimit-requests-remaining": "0", "retry-after": "20" }))).toBe("model")
    expect(refusalScope(429, of({ "anthropic-ratelimit-unified-status": "allowed" }))).toBe("model")
    expect(refusalScope(429, of({ ...rejected, "anthropic-ratelimit-unified-5h-utilization": "0.23" }))).toBe("model")
    expect(refusalScope(429, of({ ...rejected, "anthropic-ratelimit-unified-representative-claim": "seven_day_opus" }))).toBe("model")
    expect(refusalScope(429, of({ ...rejected, "anthropic-ratelimit-unified-representative-claim": "constructor" }))).toBe("model")
  })
})

describe("untilOf", () => {
  const NOW = 1_800_000_000_000
  const of = (headers: Record<string, string>) => (name: string) => Option.fromUndefinedOr(headers[name])
  test("is the claimed window's reset, else the overall one, each as an Option", () => {
    const claimed = {
      "anthropic-ratelimit-unified-representative-claim": "five_hour",
      "anthropic-ratelimit-unified-5h-reset": "1800003600",
      "anthropic-ratelimit-unified-reset": "1800009999",
    }
    expect(untilOf(of(claimed), NOW).reset).toEqual(Option.some(1_800_003_600_000))
    expect(untilOf(of({ "anthropic-ratelimit-unified-reset": "1800009999" }), NOW).reset).toEqual(Option.some(1_800_009_999_000))
    expect(untilOf(of({ "anthropic-ratelimit-unified-representative-claim": "seven_day_opus" }), NOW).reset).toBe(Option.none())
    expect(untilOf(of({}), NOW).reset).toBe(Option.none())
  })
  test("is the retry-after deadline from seconds or an HTTP date, a past date read as now, else none", () => {
    expect(untilOf(of({ "retry-after": "1.2" }), NOW).retryAfter).toEqual(Option.some(NOW + 1200))
    expect(untilOf(of({ "retry-after": "Fri, 15 Jan 2027 08:01:30 GMT" }), NOW).retryAfter).toEqual(Option.some(NOW + 90_000))
    expect(untilOf(of({ "retry-after": "Fri, 15 Jan 2027 07:58:30 GMT" }), NOW).retryAfter).toEqual(Option.some(NOW))
    expect(untilOf(of({}), NOW).retryAfter).toBe(Option.none())
  })
})
