// What Anthropic subagent sessions would have paid for their prompt cache on
// a 5-minute against an hour's lifetime, with and without keep-warm pings,
// from the cache mod's ledgers (one per host). Read-only; prints aggregates
// only: no session, login, email or id.
//
//   bun scripts/cache-lifetime-measure.ts [--days 7] --file <ledger.jsonl>...
//
// Each pair of consecutive primary requests of a subagent session (agent
// implementor, verifier, worker or any other but the main session's) is one
// gap, with the prefix the cache held after the first (its reads and writes)
// and the new prompt the second added. Its cost over a read of the prefix:
// - no ping: a read within the lifetime, else the prefix written again;
// - keep-warm (mods/cache/keep-warm.ts, with no known resume): pings every
//   lifetime less its margin while they stay within one rewrite, then lapse;
// - and the new prompt written at the lifetime's rate (5m 1.25x, 1h 2x input).
// This unit's rule pings only a session that is idle and waits on running work;
// the ledger cannot tell a gap inside a turn (a tool call running) from one
// between turns, so keep-warm's figure is an upper bound: every gap pingable.
import { readFileSync } from "node:fs"
import { parse } from "../mods/cache/filestore/request-log.ts"
import { marginOf, pingCostUsd, pingsUntil, type Prices, rewriteCostUsd } from "../mods/cache/keep-warm.ts"

const MINUTE = 60_000
const FIVE = 5 * MINUTE
const HOUR = 60 * MINUTE
const MAIN = new Set(["build", "orchestrator", "plan"])

/** USD per million tokens by model family: input, read, 5-minute write, hour write, output. */
const RATES: ReadonlyArray<{ readonly match: RegExp; readonly input: number; readonly output: number }> = [
  { match: /opus/, input: 5, output: 25 },
  { match: /sonnet/, input: 3, output: 15 },
  { match: /haiku/, input: 1, output: 5 },
  { match: /fable|mythos/, input: 5, output: 25 },
]
const pricesOf = (model: string, lifetimeMs: number): Prices | undefined => {
  const rate = RATES.find((each) => each.match.test(model))
  if (rate === undefined) return undefined
  return { input: rate.input, cacheRead: rate.input / 10, cacheWrite: rate.input * (lifetimeMs >= HOUR ? 2 : 1.25), output: rate.output }
}

export interface Gap {
  readonly gapMs: number
  readonly cached: number
  readonly added: number
  readonly model: string
}

/** One gap's cost over a read of its prefix, USD, on a lifetime, with keep-warm or not. */
export const gapCost = (gap: Gap, lifetimeMs: number, keepWarm: boolean): number => {
  const prices = pricesOf(gap.model, lifetimeMs)
  if (prices === undefined) return 0
  const added = (gap.added * prices.cacheWrite) / 1_000_000
  const read = (gap.cached * prices.cacheRead) / 1_000_000
  if (gap.gapMs < lifetimeMs) return read + added
  const rewrite = rewriteCostUsd(gap.cached, prices) + read
  if (!keepWarm) return rewrite + added
  const ping = pingCostUsd(gap.cached, prices)
  const allowed = Math.floor(rewriteCostUsd(gap.cached, prices) / ping)
  const needed = pingsUntil(0, lifetimeMs, gap.gapMs)
  return (needed <= allowed ? needed * ping + read : allowed * ping + rewrite) + added
}

const BUCKETS: ReadonlyArray<readonly [string, number]> = [
  ["<1m", MINUTE], ["1-5m", FIVE], ["5-10m", 10 * MINUTE], ["10-30m", 30 * MINUTE], ["30-60m", HOUR], ["1-2h", 2 * HOUR], [">=2h", Number.POSITIVE_INFINITY],
]

export const gapsOf = (files: ReadonlyArray<string>, since: number): ReadonlyArray<Gap> => {
  const bySession = new Map<string, Array<{ at: number; prompt: number; cached: number; model: string }>>()
  for (const file of files)
    for (const line of parse(readFileSync(file, "utf8"))) {
      if (line.at < since || line.kind !== "primary" || !line.model.startsWith("anthropic/") || MAIN.has(line.agent)) continue
      const key = `${line.host}\u0000${line.sessionID}`
      const list = bySession.get(key) ?? []
      list.push({ at: line.at, prompt: line.prompt, cached: line.read + line.write, model: line.model })
      bySession.set(key, list)
    }
  return [...bySession.values()].flatMap((list) => {
    const sorted = list.toSorted((a, b) => a.at - b.at)
    return sorted.slice(1).map((next, index) => {
      const before = sorted[index] ?? next
      return { gapMs: next.at - before.at, cached: before.cached, added: Math.max(0, next.prompt - before.cached), model: next.model }
    })
  })
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const files = argv.flatMap((flag, index) => (flag === "--file" ? [argv[index + 1] ?? ""] : []))
  const days = Number(argv[argv.indexOf("--days") + 1] ?? 7) || 7
  const newest = files.reduce((top, file) => parse(readFileSync(file, "utf8")).reduce((most, line) => Math.max(most, line.at), top), 0)
  const gaps = gapsOf(files, newest - days * 24 * HOUR)
  const counts = BUCKETS.map(([name, upper], index) => {
    const lower = index === 0 ? 0 : (BUCKETS[index - 1]?.[1] ?? 0)
    return { gap: name, requests: gaps.filter((gap) => gap.gapMs >= lower && gap.gapMs < upper).length }
  })
  const sum = (lifetime: number, warm: boolean) => gaps.reduce((total, gap) => total + gapCost(gap, lifetime, warm), 0)
  const quantile = (q: number) => gaps.map((gap) => gap.gapMs).toSorted((a, b) => a - b)[Math.floor(q * (gaps.length - 1))] ?? 0
  console.log(JSON.stringify({
    days, gaps: gaps.length,
    quantilesMinutes: Object.fromEntries([0.5, 0.75, 0.9, 0.95, 0.99].map((q) => [`p${q * 100}`, Math.round(quantile(q) / 600) / 100])),
    buckets: counts,
    costUsd: {
      "5m": Math.round(sum(FIVE, false)), "5m+keepWarm(upper bound)": Math.round(sum(FIVE, true)),
      "1h": Math.round(sum(HOUR, false)), "1h+keepWarm(upper bound)": Math.round(sum(HOUR, true)),
    },
    margins: { "5m": marginOf(FIVE) / 1000, "1h": marginOf(HOUR) / 1000 },
  }, null, 2))
}
