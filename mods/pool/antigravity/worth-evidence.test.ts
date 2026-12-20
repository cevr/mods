// The worth of an agy start, from hel's measured numbers (Dec 20): 48 Gemini turns since the week's reset spent
// 174.41 Mtok (172.6 cache reads, 1.808 output) and moved the weekly window 4.81 points; the five hours read 5% in
// agy's whole five-point steps. The pool had restarted ten minutes before (its readings are kept in memory), so
// its own readings give two short intervals, the last turns'. A start was valued above the room under the line
// and every agy start was held "admit 0". Law: a start's worth is within WORTH_FACTOR of the measured mean per start
// (the window's points since its reset over the starts that spent them), and the login admits at least one.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { AccountId, familyOf, type Spend } from "../provider/domain.ts"
import { PROVIDER } from "./data.ts"
import { GEMINI } from "./quota.ts"
import { afterRead, LoginRead, type LoginSeen, loginWidth, READ_EVERY_MS } from "./logins.ts"
import { startTokens, turnSpendId } from "./spends.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const RESET = Date.parse("2026-12-26T21:51:24Z")
const WEEK_START = RESET - 7 * 24 * HOUR
const NOW = Date.parse("2026-12-20T11:56:00Z")
/** The five hours' period: begun three hours ago. */
const FIVE_RESET = NOW + 2 * HOUR
const FAMILY = familyOf([PROVIDER], "gemini-4-neon")
const SESSIONS = 12
const TURNS = 48
const WEEK_POINTS = 4.81
/** How far a start's worth (at the rates' upper bound) may stand from the measured mean per start. */
const WORTH_FACTOR = 2

/** 48 turn sizes (Mtok) from 0.7 to 22.7, summing to 174.41; the last three are the latest turns, the last two in the intervals the restarted pool read. */
const sizes = (() => {
  const raw = Array.from({ length: TURNS }, (_, n) => 0.7 + ((n * 37) % 47) * (22 / 46))
  const tail = [22.7, 0.7, 2]
  const head = raw.slice(0, TURNS - 3)
  const scale = (174.41 - tail.reduce((a, b) => a + b, 0)) / head.reduce((a, b) => a + b, 0)
  return [...head.map((each) => each * scale), ...tail]
})()

const CACHE_SHARE = 172.6 / 174.41
/** The turns' ends: the first 45 spread over the week so far, the last three 12, 7 and 2 minutes ago. */
const TAIL_MINUTES = [12, 7, 2]
const turnAt = (n: number) => Option.getOrElse(Option.map(Option.fromUndefinedOr(TAIL_MINUTES[n - (TURNS - 3)]), (ago) => NOW - ago * MINUTE), () => WEEK_START + 30 * MINUTE + n * ((NOW - WEEK_START - 2 * HOUR) / (TURNS - 3)))
const spends: ReadonlyArray<Spend> = sizes.map((mtok, n) => ({
  id: turnSpendId({ sessionID: `s${n % SESSIONS}`, at: turnAt(n) }),
  provider: PROVIDER.id,
  account: AccountId.make("main"),
  family: FAMILY,
  at: turnAt(n),
  tokens: { input: 0, cacheWrite: 0, cacheRead: mtok * 1e6 * CACHE_SHARE, output: mtok * 1e6 * (1 - CACHE_SHARE) },
}))

/** The restarted pool's three reads, a read each READ_EVERY_MS: the week fractional, the five hours in whole five-point steps. */
const seen: LoginSeen = [[4.7, 0], [4.78, 5], [WEEK_POINTS, 5]].reduce(
  (login: LoginSeen, [week, five], n) =>
    afterRead(login, NOW - (2 - n) * READ_EVERY_MS, LoginRead.cases.Read.make({ windows: [
      { group: GEMINI, label: "Gemini Models", span: "7d", used: week! / 100, resetAt: RESET },
      { group: GEMINI, label: "Gemini Models", span: "5h", used: five! / 100, resetAt: FIVE_RESET },
    ] })),
  { label: "main", history: [], last: Option.none(), failedSince: Option.none() },
)

/** What a window's words say one start is worth, and from how many rows, and the room under its line (points). */
const said = (text: string, window: string) => {
  const found = new RegExp(`${window} \\d+% \\(line \\d+%; a start is worth ([\\d.]+) points by (\\d+) rows?, ([\\d.]+) points of room\\)`, "u").exec(text)
  return Option.map(Option.fromNullishOr(found), ([, worth, rows, room]) => ({ worth: Number(worth), rows: Number(rows), room: Number(room) }))
}

describe("an agy start's worth, from hel's measured numbers", () => {
  test("a start is worth about the measured mean per start, and the login admits starts under its line", () => {
    const width = loginWidth({ seen, spends, start: startTokens(spends), now: NOW })
    expect(width.width).toBeGreaterThanOrEqual(1)
    const week = said(width.text, "7d:gemini")
    expect(Option.isSome(week)).toBe(true)
    const mean = WEEK_POINTS / SESSIONS
    const { worth, rows } = Option.getOrThrow(week)
    expect(worth).toBeLessThanOrEqual(mean * WORTH_FACTOR)
    expect(worth).toBeGreaterThanOrEqual(mean / WORTH_FACTOR)
    expect(rows).toBeGreaterThanOrEqual(2)
  })

  test("the words of a login say, for each window, what one start is worth, from how many rows, and the room under its line", () => {
    const width = loginWidth({ seen, spends, start: startTokens(spends), now: NOW })
    for (const window of ["5h:gemini", "7d:gemini"]) expect(Option.isSome(said(width.text, window))).toBe(true)
    // Before a start's worth is known the words say so, with the room.
    const cold = loginWidth({ seen, spends: [], start: {}, now: NOW })
    expect(cold.text).toMatch(/7d:gemini \d+% \(line \d+%; a start's worth is not known yet, [\d.]+ points of room\)/u)
  })
})
