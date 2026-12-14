// The placement ranking, one case per rule: held accounts last, accounts at
// their share after those with room, then by score and weekly reset, and the
// account a session's cache is on kept unless it is held.
import { describe, expect, test } from "bun:test"
import { rankPlacement, SOFT_QUOTA_WARNING, type PlacementSlot } from "./placement.ts"

const HOUR = 3_600_000
const T0 = 1_800_000_000_000

const slot = (name: string, fields: Partial<PlacementSlot<string>> = {}): PlacementSlot<string> => ({
  slot: name,
  load: 0,
  live: 0,
  held: false,
  noRoom: false,
  ...fields,
})

describe("rankPlacement", () => {
  test("a held account is never chosen while another is eligible, and goes last", () => {
    expect(rankPlacement({ slots: [slot("a", { held: true }), slot("b"), slot("c")], spent: 0, sessions: 0 })).toEqual([
      "b",
      "c",
      "a",
    ])
  })

  test("the cache keeps its account only while the request's admission leaves it eligible; eligible accounts go before every other", () => {
    // The healthy cached account stays the choice.
    expect(rankPlacement({ slots: [slot("a"), slot("b")], spent: 0, sessions: 0, preferred: "b" })[0]).toBe("b")
    // Its account at a hold line for the model: the run moves to the alternate healthy account, the cache account after it.
    const moved = rankPlacement({ slots: [slot("a", { eligible: false }), slot("b", { eligible: false }), slot("c")], spent: 0, sessions: 0, preferred: "b" })
    expect(moved).toEqual(["c", "a", "b"])
    // A held account still goes last, after the ineligible ones.
    expect(rankPlacement({ slots: [slot("a", { held: true }), slot("b", { eligible: false }), slot("c")], spent: 0, sessions: 0, preferred: "b" })).toEqual(["c", "b", "a"])
  })

  test("with every account held, the preferred one, else the first", () => {
    const held = [slot("a", { held: true }), slot("b", { held: true })] as const
    expect(rankPlacement({ slots: [...held], spent: 0, sessions: 0 })[0]).toBe("a")
    expect(rankPlacement({ slots: [...held], spent: 0, sessions: 0, preferred: "b" })[0]).toBe("b")
  })

  test("among equal accounts, the soonest weekly reset wins; a missing reset goes last", () => {
    const ranked = rankPlacement({
      slots: [slot("a"), slot("b", { weeklyResetAt: T0 + 90 * HOUR }), slot("c", { weeklyResetAt: T0 + 20 * HOUR })],
      spent: 0,
      sessions: 0,
    })
    expect(ranked).toEqual(["c", "b", "a"])
  })

  test("accounts below their pace come first, by the soonest weekly reset", () => {
    const ranked = rankPlacement({
      slots: [
        slot("a", { sustainable: 4, live: 1, weeklyResetAt: T0 + 90 * HOUR }),
        slot("b", { sustainable: 1, live: 1, weeklyResetAt: T0 + 10 * HOUR }),
        slot("c", { sustainable: 3, live: 2, weeklyResetAt: T0 + 30 * HOUR }),
      ],
      spent: 0,
      sessions: 0,
    })
    expect(ranked).toEqual(["c", "a", "b"])
  })

  test("among accounts with room, the order is by the share of the week that would expire unused at its reset at its rate so far, per hour left ((99% − used) / hours left − used / hours elapsed, highest first), so the soonest reset and the week furthest under its line come first, unread weeks after read ones, before load", () => {
    const week = (used: number, hoursLeft: number, fields: Partial<PlacementSlot<string>> = {}) => ({ weeklyUsed: used, weeklyResetAt: T0 + hoursLeft * HOUR, ...fields })
    const ranked = rankPlacement({
      slots: [
        // Ahead of its line: (0.99 − 0.8) / 100 − 0.8 / 68 < 0.
        slot("ahead", week(0.8, 100)),
        // On its line with a late reset: 0.49 / 84 − 0.5 / 84 ≈ 0.
        slot("even", week(0.5, 84)),
        // Under its line, resetting late: 0.89 / 120 − 0.1 / 48 ≈ 0.0053.
        slot("late", week(0.1, 120)),
        // Resetting soon, far under its line, though it carries the most load: 0.59 / 10 − 0.4 / 158 ≈ 0.057.
        slot("soon", week(0.4, 10, { load: 50, live: 3 })),
        // No week read: after every read one.
        slot("unread"),
      ],
      spent: 10,
      sessions: 5,
      now: T0,
    })
    expect(ranked).toEqual(["soon", "late", "even", "ahead", "unread"])
    // A held account and one at its share still go after it, whatever their week.
    expect(rankPlacement({ slots: [slot("held", { held: true, ...week(0, 5) }), slot("full", { noRoom: true, ...week(0, 5) }), slot("ahead", week(0.8, 100))], spent: 0, sessions: 0, now: T0 })).toEqual(["ahead", "full", "held"])
    // The preferred account keeps the run whatever the week says.
    expect(rankPlacement({ slots: [slot("soon", week(0.4, 10)), slot("ahead", week(0.8, 100))], spent: 0, sessions: 0, now: T0, preferred: "ahead" })[0]).toBe("ahead")
  })

  test("weeks whose expiring share is within one step (0.05 points per hour left) are equal and placed by load, so new sessions spread over equal accounts between readings", () => {
    const week = (resetAt: number, fields: Partial<PlacementSlot<string>> = {}) => ({ weeklyUsed: 0.01, weeklyResetAt: resetAt, ...fields })
    // Two quiet weeks read a moment apart: their resets differ by that moment.
    const first = rankPlacement({ slots: [slot("a", week(T0 + 72 * HOUR)), slot("b", week(T0 + 72 * HOUR + 5))], spent: 0, sessions: 0, now: T0 })
    expect(first[0]).toBe("a")
    // A session on the first: the next fresh session goes to the second.
    const second = rankPlacement({ slots: [slot("a", week(T0 + 72 * HOUR, { live: 1 })), slot("b", week(T0 + 72 * HOUR + 5))], spent: 0, sessions: 0, now: T0 })
    expect(second[0]).toBe("b")
    // A week more than a step more expiring still goes first, whatever its load.
    const apart = rankPlacement({ slots: [slot("a", week(T0 + 72 * HOUR, { live: 3 })), slot("b", week(T0 + 96 * HOUR))], spent: 0, sessions: 0, now: T0 })
    expect(apart[0]).toBe("a")
  })

  test("an account at its share goes after every account with room, whatever its score", () => {
    const ranked = rankPlacement({
      slots: [slot("full", { noRoom: true }), slot("busy", { live: 3 })],
      spent: 0,
      sessions: 0,
    })
    expect(ranked).toEqual(["busy", "full"])
  })

  test("score is recorded load in mean sessions plus live sessions", () => {
    // Unit: $10 over 5 sessions = $2. a: 6/2 + 0 = 3. b: 0/2 + 2 = 2.
    const ranked = rankPlacement({ slots: [slot("a", { load: 6 }), slot("b", { live: 2 })], spent: 10, sessions: 5 })
    expect(ranked[0]).toBe("b")
  })

  test("the preferred account stays however much better another scores", () => {
    const ranked = rankPlacement({ slots: [slot("a", { live: 4, load: 30 }), slot("b")], spent: 10, sessions: 5, preferred: "a" })
    expect(ranked).toEqual(["a", "b"])
  })

  test("the preferred account stays whatever the pace says", () => {
    // a is over its pace and b below its own, which would put b first for a run with no cache.
    const over = [slot("a", { sustainable: 1, live: 3 }), slot("b", { sustainable: 4 })] as const
    expect(rankPlacement({ slots: [...over], spent: 0, sessions: 0 })[0]).toBe("b")
    expect(rankPlacement({ slots: [...over], spent: 0, sessions: 0, preferred: "a" })[0]).toBe("a")
    // A pace that sustains no run on a is not a quota window at its share.
    expect(rankPlacement({ slots: [slot("a", { sustainable: 0 }), slot("b")], spent: 0, sessions: 0, preferred: "a" })[0]).toBe("a")
  })

  test("a held preferred account gives way", () => {
    const ranked = rankPlacement({ slots: [slot("a", { held: true }), slot("b", { live: 3 })], spent: 0, sessions: 0, preferred: "a" })
    expect(ranked).toEqual(["b", "a"])
  })

  // The ledger, 2026-11-08 00:44:10: a build session with its hour's cache on a login at 94% of its
  // 5-hour window moved to a login with room 80 s after its last request and wrote 198k tokens again,
  // though the login it left was never refused. A usable login keeps the session's cache.
  test("the preferred account at its share stays: it is usable until it is held", () => {
    const ranked = rankPlacement({
      slots: [slot("a", { noRoom: true }), slot("b")],
      spent: 0,
      sessions: 0,
      preferred: "a",
    })
    expect(ranked[0]).toBe("a")
    const full = rankPlacement({
      slots: [slot("a", { noRoom: true, live: 3 }), slot("b", { noRoom: true })],
      spent: 0,
      sessions: 0,
      preferred: "a",
    })
    expect(full[0]).toBe("a")
  })

  test("a run with no live cache still takes an account with room before one at its share", () => {
    const ranked = rankPlacement({ slots: [slot("a", { noRoom: true }), slot("b", { live: 2 })], spent: 0, sessions: 0 })
    expect(ranked[0]).toBe("b")
  })
})

// The law (the daily riff 2026-12-13): a session whose cache still lives on a login the pool would serve stays on it,
// whatever the room, load, live sessions, pace or week of the others say; mid-TTL moves wrote the whole prompt again
// on the new login, at no saving. The admission's word comes first: a login it leaves out (its model refused, a hold,
// another login's claim) gives way, whatever its headroom. Left out by the pace alone (the daily riff 2026-12-14), a
// login under the soft quota warning keeps the run its cache is on.
describe("rankPlacement, a warm login", () => {
  const generator = (seed: number) => {
    let state = seed >>> 0
    return (high: number) => {
      state = (state + 0x6d2b79f5) >>> 0
      let t = state
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * high
    }
  }
  /** One of `options`, picked. */
  const oneOf = <A>(pick: (high: number) => number, options: readonly [A, ...A[]]): A => options[Math.floor(pick(options.length))] ?? options[0]
  const randomSlot = (pick: (high: number) => number, name: string): PlacementSlot<string> => ({
    slot: name,
    load: pick(50),
    live: Math.floor(pick(5)),
    held: pick(1) < 0.2,
    noRoom: pick(1) < 0.3,
    ...oneOf(pick, [{}, { sustainable: Math.floor(pick(5)) }]),
    ...oneOf(pick, [{}, { weeklyResetAt: T0 + pick(160) * HOUR, weeklyUsed: pick(1) }]),
    ...oneOf<Pick<PlacementSlot<string>, "eligible">>(pick, [{}, { eligible: false }, { eligible: true }]),
  })

  test("a warm login the admission leaves eligible and that is not held is kept, over any table", () => {
    let kept = 0
    for (let seed = 1; seed <= 500; seed++) {
      const pick = generator(seed)
      const index = Math.floor(pick(4))
      const before = ["a", "b", "c"].slice(0, index).map((name) => randomSlot(pick, name))
      const after = ["x", "y"].slice(0, Math.floor(pick(3))).map((name) => randomSlot(pick, name))
      const warm: PlacementSlot<string> = { ...randomSlot(pick, "warm"), held: false, eligible: true }
      const [head = warm, ...tail] = [...before, warm, ...after]
      const ranked = rankPlacement({ slots: [head, ...tail], spent: pick(100), sessions: Math.floor(pick(10)), now: T0, preferred: warm.slot })
      expect(ranked[0]).toBe(warm.slot)
      if (rankPlacement({ slots: [head, ...tail], spent: 0, sessions: 0, now: T0 })[0] !== warm.slot) kept += 1
    }
    // The runs judged warm logins that a run with no cache would leave: the law is read on moves, not on none.
    expect(kept).toBeGreaterThan(50)
  })

  // The land's merge check, 2026-12-13: a warm login with headroom kept requests a refusal of their model, a hold or
  // another login's claim had moved, and eight pool laws failed. The warm login is chosen only among logins the pool
  // would serve: the admission's word comes before the cache.
  test("a warm login the admission leaves out (its model refused, a hold, another login's claim) gives way to an eligible one, whatever its headroom", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const pick = generator(seed)
      const warm: PlacementSlot<string> = { ...randomSlot(pick, "warm"), held: false, eligible: false }
      const open: PlacementSlot<string> = { ...randomSlot(pick, "open"), held: false, eligible: true }
      const others = ["x", "y"].slice(0, Math.floor(pick(3))).map((name) => randomSlot(pick, name))
      const ranked = rankPlacement({ slots: [warm, open, ...others], spent: pick(100), sessions: Math.floor(pick(10)), now: T0, preferred: warm.slot })
      expect(ranked[0]).not.toBe(warm.slot)
    }
  })


  test("a warm login the pace alone leaves out keeps the run while under the soft warning, and gives way at it, over any table", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const pick = generator(seed)
      const used = pick(1)
      const warm: PlacementSlot<string> = { ...randomSlot(pick, "warm"), held: false, eligible: false, paced: true, used }
      const open: PlacementSlot<string> = { ...randomSlot(pick, "open"), held: false, eligible: true }
      const others = ["x", "y"].slice(0, Math.floor(pick(3))).map((name) => randomSlot(pick, name))
      const ranked = rankPlacement({ slots: [open, warm, ...others], spent: pick(100), sessions: Math.floor(pick(10)), now: T0, preferred: warm.slot })
      expect(ranked[0] === warm.slot).toBe(used < SOFT_QUOTA_WARNING)
      // Never read: no headroom known, it gives way.
      const { used: _used, ...unread } = warm
      expect(rankPlacement({ slots: [open, unread, ...others], spent: 0, sessions: 0, now: T0, preferred: warm.slot })[0]).not.toBe(warm.slot)
    }
  })
})
