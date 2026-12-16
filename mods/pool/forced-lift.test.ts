// An orchestrator's forced start (DispatchPolicy `forced`: the pool's `pace`/`reserveLaunch` asked with `force`, or a
// request of a run forced on the pool, fleet.ts `forcedOn`) passes the month's spend-evenly line: an account past it
// takes the start and the run's requests. Nothing else moves: the 5-hour hold line, the weekly hold line, the evidence
// a request goes out on and the provider's limits hold as without it; unforced, the month line holds exactly as before.
// A push no longer lifts the month: an older stored push that named one still reads, as a push without it. The fleet
// keeps the forced runs (one per session, on one pool, until its run ends) and each day's forced starts and tokens.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Match, Option, Schema } from "effect"
import { fold } from "@dotfiles/decider/decider"
import { CountForced, dayOf, empty, EndForce, type Event, Fleet, type FleetState, type ForceCommand, ForceEnded, ForcedCounted, forceEvents, forcedOn, ForceRun, KEEP_MS, keptForced, RunForced, tallyOf } from "./fleet.ts"
import { dispatchPace, FORCED_MONTH, NO_INFLIGHT, type Pace, poolPace } from "./pace.ts"
import { forcedText, leftOf, monthRiskText, Push, pushText, unresetText } from "./push.ts"
import type { QuotaWindow } from "./quota.ts"
import type { AccountStatus } from "./status.ts"
import { monthBefore, monthCatchUpAt, monthLineOf } from "./weekly-pace.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const MONTH_END = Date.parse("2026-12-01T00:00:00Z")
const MODEL = "deepseek-v4.1-flash"
const SEEDS = [1, 7, 23, 101]

interface Lines {
  readonly month: number
  readonly rolling: number
  readonly week: number
  /** When the reading was taken. */
  readonly read: number
}

const windowsOf = (now: number, lines: Lines): ReadonlyArray<QuotaWindow> => [
  { name: "5h", utilization: lines.rolling, resetAt: now + 2 * HOUR },
  { name: "7d", utilization: lines.week, resetAt: now + 3 * DAY },
  { name: "1mo", utilization: lines.month, resetAt: MONTH_END },
]
const goAccount = (id: string, now: number, lines: Partial<Lines> & { readonly month: number }): AccountStatus => {
  const full: Lines = { rolling: 0.1, week: 0.1, read: now, ...lines }
  return { credentialID: id, live: 1, load: 0, noRoom: false, reading: { at: full.read, usage: { at: full.read, samples: 1 }, windows: windowsOf(full.read, full) } }
}

/** An answer as the law compares it: runs, or held until when and why. */
const verdict = (pace: Pace) => Match.value(pace).pipe(
  Match.when({ ok: false }, (held) => ({ ok: false, retryAt: held.retryAt, reasonCode: held.reasonCode })),
  Match.orElse(() => ({ ok: true, retryAt: 0, reasonCode: "" })),
)

/** A seeded generator: the same seed, the same sequence. */
const generator = (seed: number) => {
  let state = Math.max((seed * 2654435761) >>> 0, 1)
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 4294967296
  }
}

/** One seed's accounts past their month lines and held by another line: at the 5-hour line, at the week's, spent, or read an hour ago. */
const otherwiseHeld = (seed: number) => {
  const random = generator(seed)
  const now = Date.parse("2026-11-08T00:00:00Z") + Math.floor(random() * 10 * DAY)
  const month = Math.min(0.9, monthLineOf(MONTH_END, now) + 0.01 + random() * 0.1)
  const cases: ReadonlyArray<Partial<Lines>> = [
    { rolling: 0.9 + random() * 0.1 },
    { week: 0.97 + random() * 0.03 },
    { week: 0.5 + random() * 0.3 },
    { rolling: 1 },
    { read: now - HOUR },
  ]
  return { now, month, cases }
}

/** One step of a generated month with no lift: two accounts about their month lines. */
const monthStep = (random: () => number) => {
  const now = monthBefore(MONTH_END) + Math.floor(random() * 29 * DAY)
  const line = monthLineOf(MONTH_END, now)
  const a = Math.max(0, line + (random() - 0.5) * 0.2)
  const b = Math.max(0, line + (random() - 0.5) * 0.2)
  const answer = dispatchPace([goAccount("cred_a", now, { month: a }), goAccount("cred_b", now, { month: b })], now, {}, 0, MODEL, {})
  const open = [...Arr.filter(["cred_a"], () => a < line), ...Arr.filter(["cred_b"], () => b < line)]
  return { now, a, b, answer, open }
}

describe("an orchestrator's force passes the month's spend-evenly line, and nothing else", () => {
  test("past its month line an account is held unforced and takes the request forced, its words saying the force", () => {
    const now = Date.parse("2026-11-10T12:00:00Z")
    const past = monthLineOf(MONTH_END, now) + 0.04
    const accounts = [goAccount("cred_a", now, { month: past }), goAccount("cred_b", now, { month: past - 0.02 })]
    expect(verdict(dispatchPace(accounts, now, {}, 0, MODEL))).toMatchObject({ ok: false, reasonCode: "quota-limit" })
    const forced = dispatchPace(accounts, now, {}, 0, MODEL, { forced: true })
    expect(forced).toMatchObject({ ok: true, eligible: ["cred_a", "cred_b"] })
    expect(forced.reason).toContain(`${FORCED_MONTH} (2 accounts are past it`)
    expect(forced.reason).toContain("nothing runs on it until that date")
    // A start's pace (no dispatch) reads the same force.
    expect(poolPace(accounts, now, NO_INFLIGHT, MODEL, {}, { forced: true }).ok).toBe(true)
    expect(poolPace(accounts, now, NO_INFLIGHT, MODEL, {}, {}).ok).toBe(false)
  })

  test("the 5-hour hold line, the weekly hold line, a spent window and a stale reading hold a forced start as an unforced one", () => {
    for (const seed of SEEDS) {
      const { now, month, cases } = otherwiseHeld(seed)
      for (const lines of cases) {
        // Forced, the account is paced as one whose month is under its line: every other line and limit decides.
        const without = dispatchPace([goAccount("cred_a", now, { ...lines, month: 0 })], now, {}, 0, MODEL)
        const forced = dispatchPace([goAccount("cred_a", now, { ...lines, month })], now, {}, 0, MODEL, { forced: true })
        expect([seed, verdict(forced)]).toEqual([seed, verdict(without)])
        expect(forced.reason).not.toContain("its month past its spend-evenly line")
      }
    }
  })

  test("unforced the month holds exactly as before: the same accounts held, the same opening times, over generated months", () => {
    for (const seed of SEEDS) {
      const random = generator(seed)
      for (const step of Arr.range(1, 40)) {
        const { now, a, b, answer, open } = monthStep(random)
        expect([seed, step, answer.ok]).toEqual([seed, step, open.length > 0])
        expect(answer.reason).not.toContain(FORCED_MONTH)
        Match.value(answer).pipe(
          Match.when({ ok: true }, (runs) => expect(runs.eligible).toEqual(open)),
          // Held until the first of the two months' lines passes its use, never past the reset.
          Match.orElse((held) => expect(held.retryAt > now && held.retryAt <= Math.min(monthCatchUpAt(a, MONTH_END, now), monthCatchUpAt(b, MONTH_END, now))).toBe(true)),
        )
      }
    }
  })
})

const at = Date.parse("2026-11-10T12:00:00Z")
/** Each command in turn at `at`: the events each decided, and the state they leave. */
const decided = (commands: ReadonlyArray<ForceCommand>) =>
  commands.reduce<{ readonly state: FleetState; readonly events: ReadonlyArray<ReadonlyArray<Event>> }>((so, command) => {
    const events = forceEvents(so.state, command, at)
    return { state: fold(Fleet, events, so.state), events: [...so.events, events] }
  }, { state: empty, events: [] })
const ran = (sessionID: string, starts: number) =>
  RunForced.make({ sessionID, run: { pool: "opencode-go", at }, day: dayOf(at), tally: { starts, tokens: 0 } })

describe("the fleet keeps a forced run on its pool until its run ends, and counts each day's", () => {
  test("a forced run is its session's on its pool alone; it ends with its run; a later round is forced only when forced again", () => {
    const forced = fold(Fleet, [ran("ses_child", 1)], empty)
    expect(Option.isSome(forcedOn(forced, "ses_child", "opencode-go"))).toBe(true)
    // Never another session, never another pool.
    expect(Option.isNone(forcedOn(forced, "ses_sibling", "opencode-go"))).toBe(true)
    expect(Option.isNone(forcedOn(forced, "ses_child", "anthropic"))).toBe(true)
    // A run whose end was lost is forgotten past KEEP_MS.
    expect(Option.isNone(forcedOn(keptForced(forced, at + KEEP_MS + 1), "ses_child", "opencode-go"))).toBe(true)
    const story = decided([
      ForceRun.make({ sessionID: "ses_child", pool: "opencode-go" }),
      EndForce.make({ sessionID: "ses_child" }),
      // An end with no forced run changes nothing.
      EndForce.make({ sessionID: "ses_child" }),
    ])
    expect(story.events).toEqual([[ran("ses_child", 1)], [ForceEnded.make({ sessionID: "ses_child" })], []])
    expect(Option.isNone(forcedOn(story.state, "ses_child", "opencode-go"))).toBe(true)
  })

  test("each day's forced starts count once per forced run, and its tokens only while the run is forced, on its own pool", () => {
    const story = decided([
      ForceRun.make({ sessionID: "ses_a", pool: "opencode-go" }),
      ForceRun.make({ sessionID: "ses_b", pool: "opencode-go" }),
      CountForced.make({ sessionID: "ses_a", pool: "opencode-go", tokens: 1200 }),
      // A step on another pool, or of an unforced session, counts nothing.
      CountForced.make({ sessionID: "ses_a", pool: "anthropic", tokens: 999 }),
      CountForced.make({ sessionID: "ses_other", pool: "opencode-go", tokens: 999 }),
      // Once its run ends, its steps count nothing.
      EndForce.make({ sessionID: "ses_a" }),
      CountForced.make({ sessionID: "ses_a", pool: "opencode-go", tokens: 50 }),
    ])
    expect(story.events).toEqual([
      [ran("ses_a", 1)],
      [ran("ses_b", 2)],
      [ForcedCounted.make({ pool: "opencode-go", day: dayOf(at), tally: { starts: 2, tokens: 1200 } })],
      [],
      [],
      [ForceEnded.make({ sessionID: "ses_a" })],
      [],
    ])
    expect(tallyOf(story.state, dayOf(at), "opencode-go")).toEqual({ starts: 2, tokens: 1200 })
    expect(tallyOf(story.state, dayOf(at), "anthropic")).toEqual({ starts: 0, tokens: 0 })
  })
})

describe("a push no longer lifts the month", () => {
  test("an older stored push that named a month decodes as a push without it", () => {
    const stored = {
      id: "push-go-work", goal: "go work", startedAt: at, endsAt: at + 2 * HOUR, untilDone: false, allowance: { max: 0, asNeeded: false }, by: "asked",
      scope: { host: "mac" }, month: ["opencode-go"],
    }
    const read = Option.getOrThrow(Schema.decodeUnknownOption(Push)(stored))
    expect(read).not.toHaveProperty("month")
    expect(read.goal).toBe("go work")
    expect(Object.keys(Push.fields)).not.toContain("month")
  })

  test("status and the plan say what a forced start risks in the owner's words, with each account's run-out", () => {
    const pool = { id: "opencode-go", credentials: ["cred_a"], accounts: [[{ name: "1mo", utilization: 0.46, resetAt: MONTH_END, burn: 0.01 }]] }
    expect(unresetText(pool)).toContain("a push lifts only its weekly spend-evenly line there; the month's even line")
    expect(unresetText(pool)).toContain("Only an orchestrator's forced start passes its month's and week's even lines, for that run.")
    const risk = Option.getOrThrow(monthRiskText(pool, at))
    expect(risk).toContain("A forced start on opencode-go passes its month spend-evenly line: an account may be spent before its month resets, and then nothing runs on it until that date")
    // 54% left at 1% an hour: it runs out in 54 hours, well before its reset.
    expect(risk).toContain("at the current rate (24% a day) it runs out ~")
    // With no measured burn, the month's own rate so far.
    expect(Option.getOrThrow(monthRiskText({ ...pool, accounts: [[{ name: "1mo", utilization: 0.2, resetAt: MONTH_END }]] }, at))).toContain("the month's rate so far")
    expect(Option.isNone(monthRiskText({ ...pool, accounts: [[{ name: "7d", utilization: 0.2, resetAt: at + DAY }]] }, at))).toBe(true)
    // Status: the day's count, and the run-out of the accounts past their month line only.
    const said = forcedText({ pool: "opencode-go", day: "2026-11-10", tally: { starts: 3, tokens: 4200 }, view: Option.some(pool) }, at)
    expect(said).toContain("Forced on opencode-go on 2026-11-10 (UTC): 3 starts and 4200 tokens of runs forced past its spend-evenly lines (the month's and the week's) by their orchestrators.")
    expect(said).toContain("account 1: 1mo 46%")
    const under = { ...pool, accounts: [[{ name: "1mo", utilization: monthLineOf(MONTH_END, at) - 0.05, resetAt: MONTH_END }]] }
    expect(forcedText({ pool: "opencode-go", day: "2026-11-10", tally: { starts: 1, tokens: 0 }, view: Option.some(under) }, at)).not.toContain("account 1")
    expect(forcedText({ pool: "anthropic", day: "2026-11-10", tally: { starts: 1, tokens: 10 }, view: Option.none() }, at)).toBe("Forced on anthropic on 2026-11-10 (UTC): 1 start and 10 tokens of runs forced past its spend-evenly lines (the month's and the week's) by their orchestrators.")
  })
})

describe("a push's time left", () => {
  test("a push of 0.03 hours has 2 min left, not 1 h; an hour or more reads as before", () => {
    const push = Option.getOrThrow(Schema.decodeUnknownOption(Push)({
      id: "push-short", goal: "short", startedAt: at, endsAt: at + 0.03 * HOUR, untilDone: false, allowance: { max: 0, asNeeded: false }, by: "asked", scope: { host: "mac" },
    }))
    expect(pushText(push, 0, at)).toContain(", 2 min left;")
    expect([leftOf(0), leftOf(59 * 60_000), leftOf(HOUR), leftOf(3 * HOUR), leftOf(2 * DAY)]).toEqual(["0 min", "59 min", "1 h", "3 h", "2.0 days"])
  })
})
