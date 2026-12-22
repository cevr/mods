// The law on waitingOf (plugin/keep-warm.ts): what a session waits on, read
// from its record, its children's and the waits heard from the host's events.
// A session whose step waits on a tool call (a long shell, a blocking
// ask_orchestrator), that went idle holding a handle or a monitor, or whose lane
// is still open waits on work, and the decision pings it before its 5-minute
// cache lapses; during the Sabbath's rest it waits on nothing, so no ping; and
// a resume known to come past the ping cap lets the cache lapse.
import { describe, expect, test } from "bun:test"
import { it } from "effect-bun-test"
import { DateTime, Effect, Option } from "effect"
import { rest } from "@dotfiles/decider/sabbath"
import { Decision, keepWarm, type Prices, WaitingOn, type Window } from "../keep-warm.ts"
import { type Below, makeWaits, subtreeOf, type WaitFacts, waitingFrom } from "./keep-warm.ts"

const MINUTE = 60_000
/** Wednesday 2026-12-09, 10:00 in Knowlton: a working day. */
const WEDNESDAY = Date.UTC(2026, 11, 9, 15)
/** Saturday 2026-12-12, noon in Knowlton: the Sabbath. */
const SATURDAY = Date.UTC(2026, 11, 12, 17)
const OPUS: Prices = { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 }
const IDLE = { tools: 0, background: 0 }

const facts = (at: number, over: Partial<WaitFacts>): WaitFacts => ({ running: false, waits: IDLE, children: [], resting: rest(at).on, ...over })

/** The window of a session whose newest request went out at `at`, decided at `now`, with a 5-minute cache of 100k. */
const window = (at: number, now: number, waitingOn: WaitingOn, expectedResumeAt = Option.none<number>()): Window => ({
  now,
  lastRequestAt: at,
  lifetimeMs: 5 * MINUTE,
  cachedTokens: 100_000,
  prices: OPUS,
  waitingOn,
  pings: 0,
  expectedResumeAt,
})

/** Each leaf wait as the plugin hears it: the waits log after the host's events, and the session's record. */
const leafWaits = (at: number): ReadonlyArray<readonly [string, WaitFacts]> => {
  const waits = makeWaits()
  waits.called("ses_shell", "call_shell") // a shell call running for 4.5 minutes and more
  waits.called("ses_ask", "call_ask") // ask_orchestrator, blocking until its answer
  waits.idle("ses_handle", 1) // the turn ended holding a kernel handle (a monitor is one)
  waits.called("ses_lane", "call_check") // the lane's worker runs its check
  return [
    ["a tool call running past 4.5 minutes, inside its turn", facts(at, { running: true, waits: waits.of("ses_shell") })],
    ["a blocking ask_orchestrator", facts(at, { running: true, waits: waits.of("ses_ask") })],
    ["a held handle or monitor", facts(at, { waits: waits.of("ses_handle") })],
    ["an open orchestrate lane (its worker idle but still on its call)", facts(at, { children: [{ running: false, waits: waits.of("ses_lane") }] })],
    ["an open lane whose worker holds a handle", facts(at, { children: [{ running: false, waits: { tools: 0, background: 2 } }] })],
  ]
}

describe("waitingOf", () => {
  for (const [name, each] of leafWaits(WEDNESDAY))
    test(`${name} is work, and is pinged before its 5-minute cache lapses`, () => {
      const waiting = waitingFrom(each)
      expect(waiting._tag).toBe("Work")
      const at = WEDNESDAY - 4.5 * MINUTE
      const decision = keepWarm(window(at, WEDNESDAY - MINUTE, waiting))
      expect(decision._tag).toBe("PingAt")
      if (decision._tag === "PingAt") {
        expect(decision.at).toBeGreaterThan(WEDNESDAY - MINUTE)
        expect(decision.at).toBeLessThan(at + 5 * MINUTE)
      }
    })

  for (const [name, each] of leafWaits(SATURDAY))
    test(`during the Sabbath's rest, ${name} schedules no ping`, () => {
      const waiting = waitingFrom(each)
      expect(waiting._tag).toBe("Nothing")
      expect(keepWarm(window(SATURDAY - 2 * MINUTE, SATURDAY, waiting))._tag).toBe("LetLapse")
    })

  test("a resume known to come past the ping cap lets the cache lapse", () => {
    const waiting = waitingFrom(facts(WEDNESDAY, { running: true, waits: { tools: 1, background: 0 } }))
    // 11 pings at most stay within one rewrite of a 100k prefix; a resume 3 hours on would take 44.
    expect(keepWarm(window(WEDNESDAY, WEDNESDAY + MINUTE, waiting, Option.some(WEDNESDAY + 180 * MINUTE)))).toEqual(Decision.cases.LetLapse.make({ reason: "costlier" }))
  })

  test("a turn whose request is in flight is the turn's; an idle session with nothing pending waits on nothing", () => {
    expect(waitingFrom(facts(WEDNESDAY, { running: true }))._tag).toBe("Turn")
    expect(waitingFrom(facts(WEDNESDAY, { running: true, waits: { tools: 0, background: 3 } }))._tag).toBe("Turn")
    expect(waitingFrom(facts(WEDNESDAY, {}))._tag).toBe("Nothing")
    expect(waitingFrom(facts(WEDNESDAY, { children: [{ running: false, waits: IDLE }] }))._tag).toBe("Nothing")
    expect(waitingFrom(facts(WEDNESDAY, { children: [{ running: true, waits: IDLE }] }))).toEqual(WaitingOn.cases.Work.make({ count: 1 }))
  })

  test("the waits log: a settled call, a new turn and a removed session leave nothing", () => {
    const waits = makeWaits()
    waits.called("ses_a", "one")
    waits.called("ses_a", "two")
    expect(waits.of("ses_a")).toEqual({ tools: 2, background: 0, finished: false })
    waits.settled("ses_a", "one")
    waits.settled("ses_a", "two")
    waits.idle("ses_a", 2)
    expect(waits.of("ses_a")).toEqual({ tools: 0, background: 2, finished: false })
    waits.began("ses_a")
    expect(waits.of("ses_a")).toEqual({ tools: 0, background: 0, finished: false })
    waits.called("ses_b", "three")
    waits.idle("ses_b", 1)
    waits.removed("ses_b")
    expect(waits.of("ses_b")).toEqual({ tools: 0, background: 0, finished: false })
  })

  it.effect("a tree at any depth: over random trees up to 8 deep, the subtree read is every session below, once, and one busy anywhere in it keeps the root waiting on work", () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 200; seed++) {
        let state = seed
        const next = (n: number) => {
          state = (state * 1103515245 + 12345) % 2147483648
          return state % n
        }
        const parents = new Map<string, string>()
        const depth = new Map([["ses_root", 0]])
        const ids = ["ses_root"]
        for (let index = 0; index < 1 + next(30); index++) {
          const candidates = ids.filter((id) => (depth.get(id) ?? 0) < 8)
          const parent = candidates[next(candidates.length)] ?? "ses_root"
          const id = `ses_${index}`
          parents.set(id, parent)
          depth.set(id, (depth.get(parent) ?? 0) + 1)
          ids.push(id)
        }
        const busy = ids[1 + next(ids.length - 1)] ?? "ses_0"
        const timeOf = (id: string): Below["time"] => Option.match(Option.liftPredicate(id, (each) => each === busy), { onNone: () => ({}), onSome: () => ({ busy: DateTime.makeUnsafe(2) }) })
        const children = (sessionID: string) => Effect.succeed([...parents].flatMap(([id, parent]) => Option.toArray(Option.map(Option.liftPredicate(parent, (each) => each === sessionID), (): Below => ({ id, time: timeOf(id) })))))
        const below = yield* subtreeOf(children, "ses_root")
        expect([seed, below.map((each) => each.id).toSorted()]).toEqual([seed, ids.slice(1).toSorted()])
        const deepest = Math.max(...depth.values())
        const read = below.map((each) => ({ running: each.id === busy, waits: IDLE }))
        expect([seed, deepest, waitingFrom(facts(WEDNESDAY, { children: read }))]).toEqual([seed, deepest, WaitingOn.cases.Work.make({ count: 1 })])
      }
    }),
  )
})
