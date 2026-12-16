// A push that names a pool's month (push.ts `Push.month`) lifts that pool's month spend-evenly line, as every push
// lifts the weekly one: an account past its month line takes starts and requests while the push lasts. Nothing else
// moves: the 5-hour hold line, the weekly hold line, the evidence a request goes out on and the provider's limits hold
// as without it; without such a push (none, one that names another pool, a weekly-only one, or one that ended) the
// month line holds exactly as before. The stored push only gains an optional field, read both ways.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Match, Option, Schema } from "effect"
import { dispatchPace, type MonthLift, NO_INFLIGHT, type Pace, poolPace } from "./pace.ts"
import { activeOn, evolve, liftsMonth, monthPushOf, monthRiskText, Push, PushEnded, PushStarted, type PushState, pushText, unresetText } from "./push.ts"
import type { QuotaWindow } from "./quota.ts"
import type { AccountStatus } from "./status.ts"
import { monthBefore, monthCatchUpAt, monthLineOf } from "./weekly-pace.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const MONTH_END = Date.parse("2026-12-01T00:00:00Z")
const MODEL = "deepseek-v4.1-flash"
const LIFT: MonthLift = { push: "push-month-1", until: Date.parse("2026-11-12T00:00:00Z") }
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

describe("a month push lifts the month's spend-evenly line, and nothing else", () => {
  test("past its month line an account is held without a lift and takes the request with one, with the push named and its end", () => {
    const now = Date.parse("2026-11-10T12:00:00Z")
    const past = monthLineOf(MONTH_END, now) + 0.04
    const accounts = [goAccount("cred_a", now, { month: past }), goAccount("cred_b", now, { month: past - 0.02 })]
    expect(verdict(dispatchPace(accounts, now, {}, 0, MODEL))).toMatchObject({ ok: false, reasonCode: "quota-limit" })
    const lifted = dispatchPace(accounts, now, {}, 0, MODEL, { liftMonth: LIFT })
    expect(lifted).toMatchObject({ ok: true, eligible: ["cred_a", "cred_b"] })
    expect(lifted.reason).toContain("the month's spend-evenly line is lifted by push push-month-1 until")
    expect(lifted.reason).toContain("nothing runs on it until that date")
    // A start's pace (no dispatch) reads the same lift.
    expect(poolPace(accounts, now, NO_INFLIGHT, MODEL, {}, { liftMonth: LIFT }).ok).toBe(true)
    expect(poolPace(accounts, now, NO_INFLIGHT, MODEL, {}, {}).ok).toBe(false)
  })

  test("the 5-hour hold line, the weekly hold line, a spent window and a stale reading hold under a lift as without it", () => {
    for (const seed of SEEDS) {
      const { now, month, cases } = otherwiseHeld(seed)
      for (const lines of cases) {
        // Lifted, the account is paced as one whose month is under its line: every other line and limit decides.
        const without = dispatchPace([goAccount("cred_a", now, { ...lines, month: 0 })], now, {}, 0, MODEL)
        const lifted = dispatchPace([goAccount("cred_a", now, { ...lines, month })], now, {}, 0, MODEL, { liftMonth: LIFT })
        expect([seed, verdict(lifted)]).toEqual([seed, verdict(without)])
        expect(lifted.reason).not.toContain("its month past its spend-evenly line")
      }
    }
  })

  test("without a lift the month holds exactly as before: the same accounts held, the same opening times, over generated months", () => {
    for (const seed of SEEDS) {
      const random = generator(seed)
      for (const step of Arr.range(1, 40)) {
        const { now, a, b, answer, open } = monthStep(random)
        expect([seed, step, answer.ok]).toEqual([seed, step, open.length > 0])
        expect(answer.reason).not.toContain("lifted by push")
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
/** A push as the Pushes aggregate stores one, started at `at` for two hours; `month` and `sessionID` when named. */
const pushOf = (text: string, month: Option.Option<ReadonlyArray<string>> = Option.none(), sessionID: Option.Option<string> = Option.none()): Push => ({
  id: `push-${text.replaceAll(" ", "-")}`, goal: text, startedAt: at, endsAt: at + 2 * HOUR, untilDone: false, allowance: { max: 0, asNeeded: false }, by: "asked",
  scope: Option.match(sessionID, { onNone: () => ({ host: "mac" }), onSome: (root) => ({ host: "mac", sessionID: root }) }),
  ...Option.match(month, { onNone: () => ({}), onSome: (pools) => ({ month: pools }) }),
})
const stateOf = (push: Push): PushState => evolve({ pushes: {} }, PushStarted.make({ push }))

describe("which push lifts the month", () => {
  test("only an active push on the host that names the pool's month, covering the start; a weekly-only push never", () => {
    const monthPush = stateOf(pushOf("go work", Option.some(["opencode-go"])))
    const weekly = stateOf(pushOf("week only"))
    const active = activeOn(monthPush, "mac", at + HOUR)
    expect(Option.map(monthPushOf(active, Option.none(), "opencode-go"), (push) => push.month)).toEqual(Option.some(["opencode-go"]))
    // Another pool's line is never lifted by it, nor is the month by a push that does not name it.
    expect(Option.isNone(monthPushOf(active, Option.none(), "anthropic"))).toBe(true)
    expect(Option.isNone(monthPushOf(activeOn(weekly, "mac", at + HOUR), Option.none(), "opencode-go"))).toBe(true)
    // Another host's pushes are its own.
    expect(activeOn(monthPush, "workbox", at + HOUR)).toEqual([])
    // The lift ends with the push: past its end, and once it ends.
    expect(activeOn(monthPush, "mac", at + 2 * HOUR)).toEqual([])
    expect(evolve(monthPush, PushEnded.make({ id: "push-go-work", at: at + HOUR, why: "ended by the owner" })).pushes).toEqual({})
    // A session-scoped push covers only its tree.
    const tree = activeOn(stateOf(pushOf("tree", Option.some(["opencode-go"]), Option.some("ses_root"))), "mac", at)
    expect(Option.isSome(monthPushOf(tree, Option.some("ses_root"), "opencode-go"))).toBe(true)
    expect(Option.isNone(monthPushOf(tree, Option.some("ses_other"), "opencode-go"))).toBe(true)
    expect(liftsMonth(pushOf("go work", Option.some(["opencode-go"])), "opencode-go")).toBe(true)
  })

  test("the stored push only gains an optional field: an older build reads a new push, this build reads an older one", () => {
    const push = pushOf("go work", Option.some(["opencode-go"]))
    const stored = Schema.encodeSync(Schema.toCodecJson(Push))(push)
    const { month: _month, ...olderFields } = Push.fields
    const Older = Schema.Struct(olderFields)
    const { month: _lifted, ...older } = push
    // The older build: the same push, its month unread (its line holds there).
    expect(Schema.decodeUnknownOption(Older)(stored)).toEqual(Option.some(older))
    const olderStored = Schema.encodeSync(Schema.toCodecJson(Older))(pushOf("week only"))
    const read = Option.getOrThrow(Schema.decodeUnknownOption(Push)(olderStored))
    expect(Option.fromUndefinedOr(read.month)).toEqual(Option.none())
    expect(liftsMonth(read, "opencode-go")).toBe(false)
    expect(Schema.decodeUnknownOption(Push)(stored)).toEqual(Option.some(push))
  })

  test("status, the pool's line and the plan say the lift and its risk in the owner's words", () => {
    const push = pushOf("go work", Option.some(["opencode-go"]))
    expect(pushText(push, 0, at)).toContain(`The month's spend-evenly line on opencode-go is lifted by push ${push.id} until`)
    expect(pushText(pushOf("week only"), 0, at)).not.toContain("month")
    const pool = { id: "opencode-go", credentials: ["cred_a"], accounts: [[{ name: "1mo", utilization: 0.46, resetAt: MONTH_END, burn: 0.01 }]] }
    expect(unresetText(pool)).not.toContain("only its weekly")
    expect(unresetText(pool)).toContain("its month's even line only when the push names the pool")
    expect(unresetText({ ...pool, monthLift: { push: push.id, until: push.endsAt } })).toContain(`the month's even line is lifted by push ${push.id} until`)
    const risk = Option.getOrThrow(monthRiskText(pool, at))
    expect(risk).toContain("an account may be spent before its month resets, and then nothing runs on it until that date")
    // 54% left at 1% an hour: it runs out in 54 hours, well before its reset.
    expect(risk).toContain("at the current rate (24% a day) it runs out ~")
    expect(risk).toContain("before its reset")
    // With no measured burn, the month's own rate so far.
    expect(Option.getOrThrow(monthRiskText({ ...pool, accounts: [[{ name: "1mo", utilization: 0.2, resetAt: MONTH_END }]] }, at))).toContain("the month's rate so far")
    expect(Option.isNone(monthRiskText({ ...pool, accounts: [[{ name: "7d", utilization: 0.2, resetAt: at + DAY }]] }, at))).toBe(true)
  })
})
