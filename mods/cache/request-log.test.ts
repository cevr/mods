import { describe, expect, test } from "bun:test"
import { segments } from "./fingerprint.ts"
import { judge, lineOf, type Previous, type Sent, type Tokens } from "./request-log.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE

const prompt = (date: string) => ({
  system: [{ type: "text", text: `You are Claude Code.\n\nToday is ${date}.\n\n${"rules ".repeat(500)}` }],
  messages: [{ role: "user", content: "Run the check." }],
})

const sent = (at: number, fields: Partial<Sent> = {}): Sent => ({
  at,
  kind: "primary",
  agent: "build",
  model: "anthropic/claude-x",
  ttlMs: HOUR,
  segments: segments(prompt("Friday")),
  ...fields,
})

const tokens = (prompt: number, read: number, write: number): Tokens => ({ prompt, read, write })

/** An Anthropic body as the cache plugin sees it: a breakpoint on the last tool, the last system block and the last message part. */
const anthropic = (date: string, ttls: { readonly tools?: string; readonly system?: string; readonly messages?: string } = {}) => {
  const marker = (ttl?: string) => {
    if (ttl) return { type: "ephemeral", ttl }
    return { type: "ephemeral" }
  }
  return {
    model: "claude-x",
    tools: [
      { name: "shell", description: "Run a command.", input_schema: { type: "object" } },
      { name: "read", description: "Read a file.", input_schema: { type: "object" }, cache_control: marker(ttls.tools) },
    ],
    system: [
      { type: "text", text: "You are Claude Code." },
      { type: "text", text: `Today is ${date}.`, cache_control: marker(ttls.system) },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "Run the check." }] },
      { role: "assistant", content: [{ type: "text", text: "Done.", cache_control: marker(ttls.messages) }] },
    ],
  }
}

const breakpoints = (systemMs: number, messagesMs: number) => [
  { scope: "tools" as const, ttlMs: systemMs },
  { scope: "system" as const, ttlMs: systemMs },
  { scope: "messages" as const, ttlMs: messagesMs },
]

const previous = (fields: Partial<Sent> = {}): Previous => ({ sent: sent(0, fields), tokens: tokens(40_000, 30_000, 10_000) })

describe("judge", () => {
  test("the session's first request, and a hit", () => {
    expect(judge(undefined, sent(0), tokens(40_000, 0, 40_000), false)).toEqual({ cause: "first" })
    // The new end of the prompt is written; everything before it read.
    expect(judge(previous(), sent(MINUTE), tokens(45_000, 40_000, 5_000), false)).toEqual({ cause: "hit", gapMs: MINUTE })
  })

  test("after the lifetime: expired, whatever else changed", () => {
    expect(judge(previous({ ttlMs: 5 * MINUTE }), sent(6 * MINUTE, { login: "b" }), tokens(40_000, 0, 40_000), false)).toEqual({
      cause: "expired",
      gapMs: 6 * MINUTE,
      missed: 40_000,
    })
  })

  // The daily riff, 2026-12-17/18: a move after a dead prefix is the lifetime's cost, a move off a prefix a keep-warm ping
  // held is the move's. The line names the login it left either way, so the moves can be counted apart.
  test("a move after the lifetime ran out: expired, naming the login it left; after a ping that renewed it: login", () => {
    const moved = sent(30 * MINUTE + 30_000, { login: "b" })
    expect(judge(previous({ ttlMs: 5 * MINUTE, login: "a" }), moved, tokens(325_000, 0, 325_000), false)).toEqual({
      cause: "expired",
      gapMs: 30 * MINUTE + 30_000,
      missed: 40_000,
      from: "a",
    })
    const pinged: Previous = { ...previous({ ttlMs: 5 * MINUTE, login: "a" }), warmedAt: 27 * MINUTE }
    expect(judge(pinged, moved, tokens(325_000, 0, 325_000), false)).toEqual({ cause: "login", gapMs: 30 * MINUTE + 30_000, missed: 40_000, from: "a" })
    // The ping renews the lifetime, not more: past it from the ping, the move is the lifetime's again.
    expect(judge({ ...pinged, warmedAt: 20 * MINUTE }, moved, tokens(325_000, 0, 325_000), false).cause).toBe("expired")
    expect(judge(pinged, sent(30 * MINUTE + 30_000, { login: "a" }), tokens(325_000, 324_000, 1_000), false).cause).toBe("hit")
  })

  test("inside the lifetime with ~3k read: the changed segment and the tokens before it", () => {
    const judged = judge(previous(), sent(MINUTE, { segments: segments(prompt("Saturday")) }), tokens(40_000, 3_000, 37_000), false)
    expect(judged).toMatchObject({ cause: "prefix", missed: 37_000, change: { segment: "system[0] ¶2", head: "Today is Saturday." } })
  })

  test("the pool moved the login: named, with where it came from and what else changed", () => {
    expect(judge(previous({ login: "a" }), sent(MINUTE, { login: "b" }), tokens(40_000, 0, 40_000), false)).toEqual({
      cause: "login",
      gapMs: MINUTE,
      missed: 40_000,
      from: "a",
    })
  })

  test("a compaction's request, and the request after a compaction", () => {
    expect(judge(previous(), sent(MINUTE, { kind: "compaction" }), tokens(40_000, 0, 40_000), false).cause).toBe("compaction")
    expect(judge(previous(), sent(MINUTE), tokens(8_000, 0, 8_000), true).cause).toBe("compaction")
  })

  test("an unchanged prefix the cache did not read: unchanged, not a changed prefix", () => {
    expect(judge(previous(), sent(MINUTE), tokens(40_000, 0, 40_000), false)).toEqual({ cause: "unchanged", gapMs: MINUTE, missed: 40_000 })
  })

  test("another model, and a provider that reports no cache", () => {
    expect(judge(previous(), sent(MINUTE, { model: "anthropic/claude-y" }), tokens(40_000, 0, 40_000), false).cause).toBe("model")
    const silent: Previous = { sent: sent(0), tokens: tokens(40_000, 0, 0) }
    expect(judge(silent, sent(MINUTE), tokens(40_000, 0, 0), false).cause).toBe("uncached")
  })

  test("a miss at the noise floor is a hit", () => {
    expect(judge(previous(), sent(MINUTE), tokens(40_000, 38_976, 1_024), false).cause).toBe("hit")
  })

  test("mixed ttl: a wait inside the system block's hour but past the message breakpoints' 5 minutes is its own cause", () => {
    const before = sent(0, {
      ttlMs: HOUR,
      segments: segments(anthropic("Friday", { tools: "1h", system: "1h", messages: "5m" })),
    })
    const prev: Previous = { sent: before, tokens: tokens(323_319, 0, 323_319) }
    // The daily riff's evidence: a 45-minute gap, 4,586 tokens read (the system/tools block), 318,733 written.
    expect(judge(prev, sent(45 * MINUTE), tokens(323_319, 4_586, 318_733), false)).toEqual({
      cause: "mixed-ttl",
      gapMs: 45 * MINUTE,
      missed: 318_733,
      previousBreakpoints: breakpoints(HOUR, 5 * MINUTE),
    })
    // Inside the message breakpoints' lifetime the wait explains nothing: a hit when the cache read it all.
    expect(judge(prev, sent(4 * MINUTE), tokens(323_319, 322_500, 819), false).cause).toBe("hit")
    // Past the system block's lifetime the whole cache expired.
    expect(judge(prev, sent(2 * HOUR), tokens(323_319, 0, 323_319), false).cause).toBe("expired")
  })
})

test("a line keeps the evidence and no prompt text but a system paragraph's first words", () => {
  const next = sent(MINUTE, { login: "cred-b", segments: segments(prompt("Saturday")) })
  const judgement = judge(previous({ login: "cred-b" }), next, tokens(40_000, 3_000, 37_000), false)
  const line = lineOf({ host: "workbox", sessionID: "ses_1", messageID: "msg_2", sent: next, tokens: tokens(40_000, 3_000, 37_000), judgement })
  expect(line).toEqual({
    at: MINUTE,
    host: "workbox",
    sessionID: "ses_1",
    messageID: "msg_2",
    kind: "primary",
    agent: "build",
    model: "anthropic/claude-x",
    login: "cred-b",
    ttlMs: HOUR,
    gapMs: MINUTE,
    prompt: 40_000,
    read: 3_000,
    write: 37_000,
    missed: 37_000,
    cause: "prefix",
    change: { segment: "system[0] ¶2", offsetTokens: expect.any(Number), head: "Today is Saturday." },
  })
  expect(JSON.stringify(line)).not.toContain("Run the check")
})

test("a line records the ttl each breakpoint of the request went out with, and the previous request's, from the request body", () => {
  const before = sent(0, { ttlMs: HOUR, segments: segments(anthropic("Friday", { tools: "1h", system: "1h", messages: "5m" })) })
  const next = sent(45 * MINUTE, { ttlMs: HOUR, segments: segments(anthropic("Saturday", { tools: "1h", system: "1h" })) })
  const usage = tokens(323_319, 4_586, 318_733)
  const judgement = judge({ sent: before, tokens: tokens(323_319, 0, 323_319) }, next, usage, false)
  const line = lineOf({ host: "mac", sessionID: "ses_1", sent: next, tokens: usage, judgement })
  expect(line.ttlMs).toBe(HOUR)
  expect(line.breakpoints).toEqual(breakpoints(HOUR, 5 * MINUTE))
  expect(line.previousBreakpoints).toEqual(breakpoints(HOUR, 5 * MINUTE))
  expect(line.cause).toBe("mixed-ttl")
})
