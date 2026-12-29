// pool_available's words: counts and shares, never a login's name; the Sabbath as one line; unknown never said as open;
// an answer kept a minute at most, and not past a change or a hold's end.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { AVAILABLE_DESCRIPTION, AVAILABLE_TOOL, availableText, type Built, CACHE_MS, type Cached, endsAt, type PoolAvailable, sabbathEnd, scrub, stillFresh, timeText, Verdict } from "./available.ts"

const NOW = Date.parse("2026-12-02T15:00:00Z")
const pools: ReadonlyArray<PoolAvailable> = [{
  pool: "anthropic", logins: 3, usable: 2, readAt: Option.some(NOW - 4 * 60_000), running: 2, weekly: Option.some(-0.05),
  windows: [{ name: "5h", left: 0.64, read: 3 }, { name: "7d", left: 0.41, read: 3 }],
  models: [
    { name: "anthropic/claude-opus-5-5", verdict: Verdict.cases.Open.make({ unpaced: false }) },
    { name: "anthropic/claude-fable-5", verdict: Verdict.cases.Held.make({ reason: "its own week is spent", until: NOW + 3_600_000 }) },
    { name: "anthropic/claude-sonnet-5", verdict: Verdict.cases.Unknown.make({ why: "a start reads 1 login meter first (never read)" }) },
  ],
}]
const input: Built = { builtAt: NOW - 12_000, sabbath: Option.none<number>(), pools, unpaced: ["opencode-go"], more: ["agy (gemini): runs; 2 of 3 starts fit, 1 running"], moreEnds: [] }

describe("pool_available", () => {
  test("says each model's verdict, the room in shares and counts, and how old it is", () => {
    const text = availableText(input, NOW)
    expect(text).toContain("(12 s ago)")
    expect(text).toContain("anthropic: 2/3 logins usable, 5h 64% left, 7d 41% left, read 4 min ago, 2 running, 5 pts behind even weekly pace")
    expect(text).toContain("anthropic/claude-opus-5-5: runs")
    expect(text).toContain(`anthropic/claude-fable-5: held until ${timeText(NOW + 3_600_000)}: its own week is spent`)
    expect(text).toContain("anthropic/claude-sonnet-5: unknown: a start reads 1 login meter first")
    expect(text).toContain("opencode-go/*: runs (unpaced: no pool login here)")
    expect(text).toContain("best: the pool keeps no ranking across providers")
    expect(text.length).toBeLessThan(1_500)
  })

  test("the Sabbath rest is one line for everything, with its end", () => {
    const friday = Date.parse("2026-12-05T03:00:00Z")
    const end = sabbathEnd(friday)
    expect(Option.isSome(end)).toBe(true)
    const text = availableText({ ...input, builtAt: friday, sabbath: end }, friday)
    expect(text.split("\n").filter((line) => line.startsWith("Sabbath"))).toEqual([`Sabbath: every start is held until ${timeText(Option.getOrElse(end, () => 0))}`])
    expect(Option.isNone(sabbathEnd(NOW))).toBe(true)
  })

  test("a hold's reason names no login: its id, label, email or a path", () => {
    const said = scrub("store:owner.one@example.com is held; acct-7f3e9c refused; mail x.y@example.org; see /Users/someone/.local/share/pool-auth/a.json", ["store:owner.one@example.com", "acct-7f3e9c"])
    expect(said).not.toMatch(/owner\.one|acct-7f3e9c|@|\/Users/u)
    expect(said).toContain("a login is held")
  })

  test("an answer is kept under a minute, and never past a change or a hold's end", () => {
    const cached: Cached = { key: "", changes: 4, built: input, endsAt: Option.some(input.builtAt + 30_000) }
    const at = input.builtAt
    expect(stillFresh(cached, "", at + 20_000, 4)).toBe(true)
    expect(stillFresh(cached, "anthropic/claude-opus-5-5", at + 20_000, 4)).toBe(false)
    expect(stillFresh(cached, "", at + 20_000, 5)).toBe(false)
    expect(stillFresh(cached, "", at + 30_000, 4)).toBe(false)
    expect(stillFresh({ ...cached, endsAt: Option.none() }, "", at + CACHE_MS - 1, 4)).toBe(true)
    expect(stillFresh({ ...cached, endsAt: Option.none() }, "", at + CACHE_MS, 4)).toBe(false)
    expect(endsAt(input)).toEqual(Option.some(NOW + 3_600_000))
  })

  test("a silent peer says starts run and names the skipped peer (never no time opens it); NoAgreement still prints HELD", () => {
    const skippedText = availableText({
      ...input,
      pools: [{
        ...pools[0]!,
        models: [{ name: "anthropic/claude-opus-5-5", verdict: Verdict.cases.Open.make({ unpaced: false, skipped: [{ peer: "third", why: "no answer in 10s" }] }) }],
      }],
    }, NOW)
    expect(skippedText).toContain("anthropic/claude-opus-5-5: runs; launch agreement skipped third: no answer in 10s")
    expect(skippedText).not.toContain("HELD")
    expect(skippedText).not.toContain("no time opens it")

    const heldText = availableText({
      ...input,
      pools: [{
        ...pools[0]!,
        models: [{ name: "anthropic/claude-opus-5-5", verdict: Verdict.cases.NoAgreement.make({ reason: "launch agreement unavailable: third: has not installed negotiated launch admission" }) }],
      }],
    }, NOW)
    expect(heldText).toContain("anthropic/claude-opus-5-5: HELD: launch agreement unavailable: third: has not installed negotiated launch admission; no time opens it")
  })

  test("its description is two sentences and small: every session's tool list carries it", () => {
    expect(AVAILABLE_TOOL).toBe("pool_available")
    expect(AVAILABLE_DESCRIPTION.split(/\. /u)).toHaveLength(2)
    expect(AVAILABLE_TOOL.length + AVAILABLE_DESCRIPTION.length).toBeLessThan(300)
  })
  test("models of one pool that would get one same verdict are one line; each model is named once, with the verdict it gets alone", () => {
    const verdicts = [
      Verdict.cases.Open.make({ unpaced: false }),
      Verdict.cases.Held.make({ reason: "the pool's weekly pace is over", until: NOW + 3_600_000 }),
      Verdict.cases.Held.make({ reason: "the pool's weekly pace is over", until: NOW + 7_200_000 }),
      Verdict.cases.Unknown.make({ why: "a start reads 1 login meter first (never read)" }),
    ]
    // The models' verdicts as each model's own line says it (`<model>: <verdict>`), from an answer's pool lines.
    const said = (text: string) =>
      text.split("\n").filter((line) => line.startsWith("  ")).flatMap((line) => {
        const at = line.indexOf(": ")
        return line.slice(2, at).split(", ").map((name) => [name, line.slice(at + 2)] as const)
      })
    let state = 23
    const next = (n: number) => {
      state = (state * 1103515245 + 12345) % 2147483648
      return state % n
    }
    for (let round = 0; round < 200; round += 1) {
      const models = Array.from({ length: 1 + next(6) }, (_, index) => ({ name: `anthropic/model-${index}`, verdict: verdicts[next(verdicts.length)] ?? verdicts[0]! }))
      const grouped = said(availableText({ ...input, pools: [{ ...pools[0]!, models }] }, NOW))
      const alone = models.flatMap((model) => said(availableText({ ...input, pools: [{ ...pools[0]!, models: [model] }] }, NOW)))
      expect(grouped.map(([name]) => name).toSorted()).toEqual(models.map((model) => model.name).toSorted())
      expect(new Map(grouped)).toEqual(new Map(alone))
      // One line a verdict: as many model lines as distinct verdicts.
      const lines = availableText({ ...input, pools: [{ ...pools[0]!, models }] }, NOW).split("\n").filter((line) => line.startsWith("  "))
      expect(lines).toHaveLength(new Set(alone.map(([, verdict]) => verdict)).size)
    }
  })
})
