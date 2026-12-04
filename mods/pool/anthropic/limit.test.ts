// What a Claude response's refusal holds, from its status and headers: the
// reader moved here from quota.ts (its cases moved unchanged).
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { refusalScope } from "./limit.ts"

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
