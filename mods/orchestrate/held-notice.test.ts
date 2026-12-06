// The held notice's decision (held-notice.ts): one notice per hold, gathered per parent at most once a window, none
// over the Sabbath's rest, and a reason that names no login. The world-level laws are in
// cmd/orchestrate/held-notice.sim.test.ts.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { Fact, HELD_NOTICE, decide, empty, evolve, render, withoutLogins, type State } from "./held-notice.ts"

const T0 = Date.parse("2026-11-04T15:00:00Z")
const { afterMs: AFTER, windowMs: WINDOW } = HELD_NOTICE
const route = { provider: "antigravity", model: "gemini-3-pro" }
const held = (child: string, at: number, reason = "every open agy login is ahead of its even weekly pace", until: Option.Option<number> = Option.some(T0 + 3_600_000), noticed = false): Fact =>
  Fact.cases.Held.make({ child, parent: "ses_parent", description: `worker ${child}`, at, reason, noticed, ...Option.match(until, { onNone: () => ({}), onSome: (value) => ({ until: value }) }) })
const stepped = (child: string, on = route) => Fact.cases.Stepped.make({ child, route: on })
const sent = (at: number, children: ReadonlyArray<string>) => Fact.cases.Sent.make({ parent: "ses_parent", at, children })
const fold = (facts: ReadonlyArray<Fact>, from: State = empty) => facts.reduce(evolve, from)
const none = Option.none<number>()

describe("the held notice", () => {
  test("a hold says nothing before the bound, then is told once; re-latched with new words and time it stays told", () => {
    const state = fold([stepped("ses_a"), held("ses_a", T0)])
    expect(decide(state, T0 + AFTER - 1, none)).toEqual({ notices: [], next: Option.some(T0 + AFTER) })
    const due = decide(state, T0 + AFTER, none)
    expect(due.notices.map((notice) => notice.holds.map((hold) => hold.child))).toEqual([["ses_a"]])
    const told = evolve(state, sent(T0 + AFTER, ["ses_a"]))
    const relatched = fold([stepped("ses_a"), held("ses_a", T0 + 2 * AFTER, "agy: 4 running here", Option.some(T0 + 9_000_000))], told)
    expect(decide(relatched, T0 + 10 * AFTER, none).notices).toEqual([])
  })

  test("a child that ran and is held again is a new hold", () => {
    const told = fold([held("ses_a", T0), sent(T0 + AFTER, ["ses_a"]), Fact.cases.Ran.make({ child: "ses_a" }), held("ses_a", T0 + 5 * AFTER)])
    expect(decide(told, T0 + 6 * AFTER, none).notices.length).toBe(1)
  })

  test("holds that pass the bound inside one window are one notice; one that ended by then is not in it", () => {
    const first = fold([held("ses_a", T0), held("ses_b", T0 + 10_000), held("ses_c", T0 + 20_000)])
    const firstDecision = decide(first, T0 + AFTER, none)
    expect(firstDecision.notices.map((notice) => notice.holds.map((hold) => hold.child))).toEqual([["ses_a"]])
    const after = fold([sent(T0 + AFTER, ["ses_a"]), Fact.cases.Ran.make({ child: "ses_c" })], first)
    expect(decide(after, T0 + AFTER + 30_000, none)).toEqual({ notices: [], next: Option.some(T0 + AFTER + WINDOW) })
    expect(decide(after, T0 + AFTER + WINDOW, none).notices.map((notice) => notice.holds.map((hold) => hold.child))).toEqual([["ses_b"]])
  })

  test("a hold released, or past its until, is not told; one with no until stands", () => {
    const state = fold([held("ses_a", T0, "held", Option.some(T0 + AFTER)), held("ses_b", T0), Fact.cases.Released.make({ child: "ses_b" }), held("ses_c", T0, "held", none)])
    expect(decide(state, T0 + AFTER, none).notices.flatMap((notice) => notice.holds.map((hold) => hold.child))).toEqual(["ses_c"])
  })

  test("over the Sabbath's rest nothing is told; a hold still standing when it ends is decided again then", () => {
    const state = fold([held("ses_a", T0)])
    expect(decide(state, T0 + AFTER, Option.some(T0 + 1_800_000))).toEqual({ notices: [], next: Option.some(T0 + 1_800_000) })
    expect(decide(state, T0 + 1_800_000, none).notices.length).toBe(1)
  })

  test("a hold this copy finds told before it started is not told again", () => {
    const state = fold([held("ses_a", T0, "held", Option.some(T0 + 3_600_000), true)])
    expect(decide(state, T0 + 10 * AFTER, none).notices).toEqual([])
  })

  test("the reason keeps the holder's words and drops every login's label, address and account id", () => {
    expect(withoutLogins("agy: 4 running here, as many as the logins admit now (main 4); this one starts when one ends or a login widens.")).toBe(
      "agy: 4 running here, as many as the logins admit now; this one starts when one ends or a login widens.",
    )
    expect(withoutLogins("every agy login needs a sign-in (main, alt): `bun cmd/pool/signin.ts`.")).toBe("every agy login needs a sign-in.")
    expect(withoutLogins("one is back on it Dec 5, 2026, 11:58 PM EST.")).toBe("one is back on it Dec 5, 2026, 11:58 PM EST.")
    expect(withoutLogins("the agy logins admit 4 now (main 4: 5h:gemini 8% (line 100%), 7d:gemini 3% (line 23%)); retry soon.")).toBe("the agy logins admit 4 now; retry soon.")
    expect(withoutLogins("dotfiles-opencode.pool: every pool account needs a new sign-in (store:a). Sign in to them again")).not.toContain("store:a")
    for (const reason of ["the 5h window of acct9f8e7d6c5b4a is full", "held for owner@example.org", "login agy:zelda7 is ahead [zelda7]"])
      expect(withoutLogins(reason)).not.toMatch(/acct9f8e7d6c5b4a|owner@example.org|zelda7/)
  })

  test("three children held together are one notice naming each: its provider and model, why, until when, and the two choices", () => {
    const state = fold([
      stepped("ses_a"),
      held("ses_a", T0, "every open agy login is ahead of its even weekly pace (main 4); one is back on it Dec 5, 9:02 PM."),
      stepped("ses_b", { provider: "anthropic", model: "claude-opus-5-5" }),
      held("ses_b", T0 + 5_000, "every pool account needs a new sign-in (store:a)", none),
      held("ses_c", T0 + 9_000, "agy: 4 running here, as many as the logins admit now (main 4); this one starts when one ends or a login widens.", Option.some(T0 + 600_000)),
    ])
    const [notice] = decide(state, T0 + AFTER + 9_000, none).notices
    expect(notice?.holds.length).toBe(3)
    const said = render(notice ?? { parent: "", at: 0, holds: [] }, "America/Toronto")
    expect(said.description).toBe("3 subagents held by their provider")
    expect(said.text).toContain("held on antigravity/gemini-3-pro")
    expect(said.text).toContain("held on anthropic/claude-opus-5-5")
    expect(said.text).toContain("held on an unknown provider and model")
    expect(said.text).toContain("until unknown; it resumes by itself when the hold lifts")
    expect(said.text).toContain("pool_available shows what can start now")
    expect(said.text).not.toMatch(/main 4|store:a/)
  })
})
