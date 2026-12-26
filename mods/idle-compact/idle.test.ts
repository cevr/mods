import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { atResume, beforeMove, COLD_TOKENS, Decision, due, type Facts, type LastRequest, type Move, MoveDecision, type Policy, ResumeDecision, thresholdOf } from "./idle.ts"
import type { Price } from "./price.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE

const POLICY: Policy = { ttl: Option.none(), margins: { short: MINUTE, long: 5 * MINUTE }, ratio: 0.3, cap: 60_000, subagents: false }

const request = (fields: Partial<LastRequest> = {}): LastRequest => ({
  startedAt: 0,
  prompt: 100_000,
  cached: true,
  ttl: Option.some(5 * MINUTE),
  window: Option.some(1_000_000),
  model: { providerID: "anthropic", id: "claude-opus-5-5" },
  agent: "build",
  ...fields,
})

const facts = (fields: Partial<Facts> = {}, last: Partial<LastRequest> = {}): Facts => ({
  child: false,
  running: false,
  busy: [],
  last: Option.some(request(last)),
  compacted: false,
  onSummary: false,
  checkpoint: { way: "summary" },
  model: Option.none(),
  ...fields,
})

const reason = (decision: Decision) => (decision._tag === "Skip" ? decision.reason : undefined)
const at = (decision: Decision) => (decision._tag === "Due" ? decision.at : undefined)

describe("what a session that receives input builds its next request from", () => {
  const cold = { child: true }
  const big = { prompt: COLD_TOKENS + 1 }
  const sent = (given: Facts, now: number, policy = POLICY) => ResumeDecision.$match(atResume(given, now, policy), { Fold: () => "fold", Send: ({ reason }) => reason })

  const expired = (prompt: number, ttl: number, agoMs: number) =>
    ResumeDecision.Fold({ prompt, cause: { kind: "expired", ttl, agoMs } })

  test("a cold resume keeps its log at 59k, 60k and the 64k floor, and folds above the floor (64,001, 80k, 100k)", () => {
    // Under 64k a fold writes the checkpoint's 64k estimated prompt where the rewrite writes less: not cheaper (price.ts).
    for (const prompt of [59_000, 60_000, 64_000]) expect(sent(facts(cold, { prompt }), HOUR)).toBe("too-small")
    for (const prompt of [64_001, 80_000, 100_000]) expect(atResume(facts(cold, { prompt }), 6 * MINUTE, POLICY)).toEqual(expired(prompt, 5 * MINUTE, MINUTE))
    expect(sent(facts(cold, big), 5 * MINUTE)).toBe("warm")
  })

  test("a resume on another provider's model folds above the floor even when its cache is warm; a same-provider model keeps its behaviour", () => {
    const moved = { model: Option.some({ providerID: "deepseek", id: "deepseek-v4" }) }
    expect(atResume(facts({ ...cold, ...moved }, { prompt: 80_000 }), MINUTE, POLICY)).toEqual(
      ResumeDecision.Fold({ prompt: 80_000, cause: { kind: "provider-switch", from: "anthropic", to: "deepseek" } }),
    )
    // A request that never cached or whose lifetime is unknown still folds on a provider switch: the new provider holds no cache.
    expect(sent(facts({ ...cold, ...moved }, { prompt: 80_000, cached: false, ttl: Option.none() }), MINUTE)).toBe("fold")
    const same = { model: Option.some({ providerID: "anthropic", id: "claude-sonnet" }) }
    expect(sent(facts({ ...cold, ...same }, { prompt: 80_000 }), MINUTE)).toBe("warm")
    expect(sent(facts({ ...cold, ...same }, { prompt: 80_000 }), 6 * MINUTE)).toBe("fold")
  })

  test("a provider switch below the floor leaves the resume as it was", () => {
    const moved = { model: Option.some({ providerID: "deepseek", id: "deepseek-v4" }) }
    for (const prompt of [59_000, 60_000, 64_000]) expect(sent(facts({ ...cold, ...moved }, { prompt }), MINUTE)).toBe("too-small")
  })

  test("a root past the floor folds when its cache expired; a warm root and one at or under the floor stay on their transcript", () => {
    const root = { child: false }
    for (const prompt of [59_000, 60_000, 64_000]) expect(sent(facts(root, { prompt }), HOUR)).toBe("too-small")
    expect(atResume(facts(root, { prompt: 64_001 }), 6 * MINUTE, POLICY)).toEqual(expired(64_001, 5 * MINUTE, MINUTE))
    expect(atResume(facts(root, { prompt: 80_000 }), 6 * MINUTE, POLICY)).toEqual(expired(80_000, 5 * MINUTE, MINUTE))
    expect(sent(facts(root, { prompt: 80_000 }), 5 * MINUTE)).toBe("warm")
  })

  test("a session with no request since its compaction, one on its summary, or no known cache stays on its transcript", () => {
    expect(sent(facts({ ...cold, compacted: true }, big), HOUR)).toBe("compacted")
    expect(sent(facts({ ...cold, last: Option.none() }), HOUR)).toBe("no-request")
    expect(sent(facts({ ...cold, onSummary: true }, big), HOUR)).toBe("no-new-work")
    expect(sent(facts(cold, { ...big, cached: false }), HOUR)).toBe("no-cache")
    expect(sent(facts(cold, { ...big, ttl: Option.none() }), HOUR)).toBe("ttl-unknown")
  })

  test("the policy's lifetime stands over the request's", () => {
    expect(sent(facts(cold, big), 30_000, { ...POLICY, ttl: Option.some(20_000) })).toBe("fold")
  })
})

describe("when an idle session compacts", () => {
  test("a five-minute cache: one minute before it expires, counted from the request's start", () => {
    const decision = due(facts({}, { startedAt: 1_000 }), 2_000, POLICY)
    expect(decision).toEqual(Decision.Due({ at: 1_000 + 4 * MINUTE, expiresAt: 1_000 + 5 * MINUTE, ttl: 5 * MINUTE, prompt: 100_000, threshold: 60_000 }))
  })

  test("an hour's cache: five minutes before it expires", () => {
    expect(at(due(facts({}, { ttl: Option.some(HOUR) }), 0, POLICY))).toBe(55 * MINUTE)
  })

  test("the margins are the policy's, and a margin longer than the cache means at once", () => {
    const policy = { ...POLICY, margins: { short: 5_000, long: 10 * MINUTE } }
    expect(at(due(facts({}, { ttl: Option.some(20_000) }), 0, policy))).toBe(15_000)
    expect(at(due(facts({}, { ttl: Option.some(HOUR) }), 0, policy))).toBe(50 * MINUTE)
    expect(at(due(facts({}, { startedAt: 100, ttl: Option.some(20_000) }), 0, { ...policy, margins: { short: 30_000, long: 0 } }))).toBe(100)
  })

  test("the policy's ttl overrides the provider's, and stands in for an unknown one", () => {
    const policy = { ...POLICY, ttl: Option.some(20_000), margins: { short: 5_000, long: 5 * MINUTE } }
    expect(at(due(facts(), 0, policy))).toBe(15_000)
    expect(at(due(facts({}, { ttl: Option.none() }), 0, policy))).toBe(15_000)
  })

  test("past the due time but before expiry it is due now", () => {
    const decision = due(facts(), 4.5 * MINUTE, POLICY)
    expect(decision._tag).toBe("Due")
    expect(at(decision)).toBeLessThan(4.5 * MINUTE)
  })

  test("the threshold is 30% of the window or 60k, whichever is smaller; 60k when the window is unknown", () => {
    expect(thresholdOf(Option.some(1_000_000), POLICY)).toBe(60_000)
    expect(thresholdOf(Option.some(128_000), POLICY)).toBe(38_400)
    expect(thresholdOf(Option.none(), POLICY)).toBe(60_000)
    expect(reason(due(facts({}, { prompt: 60_000 }), 0, POLICY))).toBe("too-small")
    expect(due(facts({}, { prompt: 60_001 }), 0, POLICY)._tag).toBe("Due")
    expect(reason(due(facts({}, { prompt: 38_400, window: Option.some(128_000) }), 0, POLICY))).toBe("too-small")
    expect(due(facts({}, { prompt: 40_000, window: Option.some(128_000) }), 0, POLICY)._tag).toBe("Due")
    expect(reason(due(facts({}, { prompt: 90_000 }), 0, { ...POLICY, cap: 100_000 }))).toBe("too-small")
  })

  test("never while an execution runs, a foreground subagent's included, or for a subagent's own session", () => {
    expect(reason(due(facts({ running: true }), 0, POLICY))).toBe("running")
    // A foreground subagent is its parent's running tool call: the parent runs, whatever else runs beside it.
    expect(reason(due(facts({ running: true, busy: ["subagent reviewer"] }), 0, POLICY))).toBe("running")
    expect(reason(due(facts({ child: true }), 0, POLICY))).toBe("subagent-session")
    expect(due(facts({ child: true }), 0, { ...POLICY, subagents: true })._tag).toBe("Due")
  })

  test("never while it waits on its own background work or a held start, at any time in its cache's lifetime", () => {
    // That work wakes it when it ends, keep-warm holding its cache warm till then: compacted, the wake writes it whole.
    for (const busy of [["subagent reviewer"], ["shell codex-bridge wait"], ["a start the pool holds"]]) {
      for (const now of [0, 30 * MINUTE, 55 * MINUTE, HOUR - 1]) expect(reason(due(facts({ busy }, { ttl: Option.some(HOUR) }), now, POLICY))).toBe("waiting")
    }
    expect(at(due(facts({}, { ttl: Option.some(HOUR) }), 0, POLICY))).toBe(55 * MINUTE)
  })

  test("never twice for one cache, and not before a first request", () => {
    expect(reason(due(facts({ compacted: true }), 0, POLICY))).toBe("compacted")
    expect(reason(due(facts({ last: Option.none() }), 0, POLICY))).toBe("no-request")
  })

  test("not without cache information: no lifetime known, or a request the provider did not cache", () => {
    expect(reason(due(facts({}, { ttl: Option.none() }), 0, POLICY))).toBe("no-cache")
    expect(reason(due(facts({}, { cached: false }), 0, POLICY))).toBe("no-cache")
  })

  test("not on a lifetime that could not be read: no default stands in, though the policy's ttl still decides", () => {
    const unread = { ttl: Option.none(), unresolved: "the catalog cannot be read" }
    expect(reason(due(facts({}, unread), 0, POLICY))).toBe("ttl-unknown")
    expect(reason(due(facts({}, { ...unread, cached: false }), 0, POLICY))).toBe("no-cache")
    const policy = { ...POLICY, ttl: Option.some(20_000), margins: { short: 5_000, long: 5 * MINUTE } }
    expect(at(due(facts({}, unread), 0, policy))).toBe(15_000)
  })

  test("not once the cache has expired: compacting would write it all again", () => {
    expect(reason(due(facts(), 5 * MINUTE, POLICY))).toBe("expired")
    expect(reason(due(facts({}, { ttl: Option.some(HOUR) }), 2 * HOUR, POLICY))).toBe("expired")
  })

  test("not again until new work: the first request on top of a compaction's summary is none", () => {
    // Whatever made the compaction, idle, automatic or manual: the context starts at it, and the summary's own request is no request of the session's.
    expect(reason(due(facts({ onSummary: true }, { prompt: 150_000 }), 0, POLICY))).toBe("no-new-work")
    expect(due(facts({ onSummary: false }, { prompt: 150_000 }), 0, POLICY)._tag).toBe("Due")
  })

  test("only when compacting costs less than the next request writing the whole prompt again", () => {
    // Opus 5.5 as the catalog prices it; Anthropic bills the one-hour write at twice the input rate.
    const opus: Price = { rates: [{ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }], anthropic: true }
    const hour = { ttl: Option.some(HOUR), price: opus }
    // Break-even on an hour's cache: (32k * $20 + 64k * $8) / ($8 - $0.20) = 147,693 tokens.
    expect(reason(due(facts({}, { ...hour, prompt: 147_692 }), 0, POLICY))).toBe("costs-more")
    expect(at(due(facts({}, { ...hour, prompt: 147_693 }), 0, POLICY))).toBe(55 * MINUTE)
    // A five-minute write costs less to let expire: (32k * $20 + 64k * $5) / ($5 - $0.20) = 200k.
    expect(reason(due(facts({}, { price: opus, prompt: 200_000 }), 0, POLICY))).toBe("costs-more")
    expect(due(facts({}, { price: opus, prompt: 200_001 }), 0, POLICY)._tag).toBe("Due")
    // The policy's lifetime decides when, the request's what its write was billed at.
    expect(reason(due(facts({}, { price: opus, prompt: 160_000 }), 0, { ...POLICY, ttl: Option.some(HOUR) }))).toBe("costs-more")
  })

  test("a provider that bills no cache writes bills a rewritten prompt as input; an unpriced model compacts on the threshold alone", () => {
    const gpt: Price = { rates: [{ input: 2, output: 16, cacheRead: 0.2, cacheWrite: 0 }], anthropic: false }
    // (32k * $16 + 64k * $2) / ($2 - $0.20) = 355,556 tokens.
    expect(reason(due(facts({}, { price: gpt, prompt: 355_555 }), 0, POLICY))).toBe("costs-more")
    expect(due(facts({}, { price: gpt, prompt: 355_556 }), 0, POLICY)._tag).toBe("Due")
    const free: Price = { rates: [{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }], anthropic: false }
    expect(due(facts({}, { price: free, prompt: 60_001 }), 0, POLICY)._tag).toBe("Due")
    expect(due(facts({}, { prompt: 60_001 }), 0, POLICY)._tag).toBe("Due")
  })
})

describe("whether a session the pool moves compacts first", () => {
  const opus: Price = { rates: [{ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }], anthropic: true }
  const served: Move = { from: "cred_a", to: "cred_b", fromServes: true }
  const held: Move = { ...served, fromServes: false }
  const owner = (prompt: number) => facts({}, { prompt, price: opus, ttl: Option.some(HOUR) })
  const decided = MoveDecision.$match({ Compact: ({ on }) => `compact on ${on}`, Stay: ({ reason }) => reason })

  test("the owner's example: 211k tokens about to move compact first, the summary on the warm old login; 20k just move", () => {
    expect(decided(beforeMove(owner(211_000), served, POLICY))).toBe("compact on old")
    expect(decided(beforeMove(owner(20_000), served, POLICY))).toBe("too-small")
  })

  test("the old login held: the summary would read the prompt uncached on the new one, which at 211k costs more than the move", () => {
    expect(decided(beforeMove(owner(211_000), held, POLICY))).toBe("costs-more")
    expect(decided(beforeMove(owner(400_000), held, POLICY))).toBe("compact on new")
  })

  test("an unpriced model compacts on the threshold alone; a session the subagent policy or a running turn would skip still compacts", () => {
    expect(decided(beforeMove(facts({ child: true, running: true }, { prompt: 211_000 }), served, POLICY))).toBe("compact on old")
  })

  test("never twice for one cache, and never on a summary: a compacted session that moves again soon stays", () => {
    expect(decided(beforeMove({ ...owner(211_000), compacted: true }, served, POLICY))).toBe("compacted")
    expect(decided(beforeMove({ ...owner(211_000), onSummary: true }, served, POLICY))).toBe("no-new-work")
    expect(decided(beforeMove(facts({ last: Option.none() }), served, POLICY))).toBe("no-request")
  })
})

describe("a session whose checkpoint is the view of its log (written with no model call)", () => {
  const opus: Price = { rates: [{ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }], anthropic: true }
  const served: Move = { from: "cred_a", to: "cred_b", fromServes: true }
  const held: Move = { ...served, fromServes: false }
  const hour = { price: opus, ttl: Option.some(HOUR) }
  const derived = (prompt: number) => facts({ checkpoint: { way: "derived" } }, { prompt, ...hour })
  /** The whole cost of a derived compaction: the next request writing the checkpoint's prompt, 64k at the one-hour $8. */
  const CHECKPOINT_WRITE = (64_000 * 8) / 1_000_000
  const decided = MoveDecision.$match({
    Compact: ({ on, bill }) => ({ decided: `compact on ${on}`, cost: Option.map(bill, (paid) => paid.cost) }),
    Stay: ({ reason, bill }) => ({ decided: reason, cost: Option.map(bill, (paid) => paid.cost) }),
  })

  test("the owner's case: a 194k prompt about to move compacts first whether the old login serves or is held, paying only the checkpoint's write", () => {
    for (const prompt of [194_000, 211_000])
      for (const [move, on] of [[served, "old"], [held, "new"]] as const)
        expect(decided(beforeMove(derived(prompt), move, POLICY))).toEqual({ decided: `compact on ${on}`, cost: Option.some(CHECKPOINT_WRITE) })
  })

  test("below the threshold it moves as it is; just above it, compacting pays once the prompt passes the checkpoint's own 64k", () => {
    expect(decided(beforeMove(derived(60_000), held, POLICY)).decided).toBe("too-small")
    expect(decided(beforeMove(derived(64_000), held, POLICY)).decided).toBe("costs-more")
    expect(decided(beforeMove(derived(64_001), held, POLICY)).decided).toBe("compact on new")
  })

  test("a model summary, and a way that could not be read, answer exactly as before", () => {
    const model = (prompt: number, checkpoint: Facts["checkpoint"]) => facts({ checkpoint }, { prompt, ...hour })
    for (const checkpoint of [{ way: "summary" }, { way: "unread", why: "no orchestrate plugin" }] as const) {
      expect(decided(beforeMove(model(211_000, checkpoint), served, POLICY)).decided).toBe("compact on old")
      expect(decided(beforeMove(model(194_000, checkpoint), held, POLICY)).decided).toBe("costs-more")
      expect(decided(beforeMove(model(211_000, checkpoint), held, POLICY)).decided).toBe("costs-more")
      expect(decided(beforeMove(model(400_000, checkpoint), held, POLICY)).decided).toBe("compact on new")
      expect(reason(due(model(147_692, checkpoint), 0, POLICY))).toBe("costs-more")
    }
  })

  test("idle: a derived checkpoint compacts before its cache expires once the prompt passes the checkpoint's 64k", () => {
    expect(reason(due(derived(64_000), 0, POLICY))).toBe("costs-more")
    expect(at(due(derived(64_001), 0, POLICY))).toBe(55 * MINUTE)
    expect(at(due(derived(147_692), 0, POLICY))).toBe(55 * MINUTE)
  })
})
