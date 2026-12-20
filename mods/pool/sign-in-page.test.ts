// A source whose sign-in expires or cannot be read pages the owner once after
// two consecutive bad reads, keeps one mark per expiry across restarts, and
// pages again after a good read.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import {
  EMPTY,
  type PageState,
  type SignInSourceSpec,
  decodeState,
  decodeStored,
  encodeState,
  noticeText,
  observeOne,
  observeSnapshot,
  source,
  sourceKey,
  wakeNotifyAsk,
} from "./sign-in-page.ts"

const spec = (kind: string): SignInSourceSpec => ({ kind, label: kind + " label", signIn: "sign-in " + kind })

const seedRandom = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 2 ** 32
  }
}

const replay = (seed: number) => {
  const random = seedRandom(seed)
  const sources = ["alpha", "beta", "gamma", "delta"].map((kind) => source(spec(kind), "account-" + kind + "@example.com"))
  let state: PageState = EMPTY
  let notices = 0
  let expected = 0
  const streak = new Map<string, number>()
  for (let step = 0; step < 50; step++) {
    const picked = Option.getOrThrow(Option.fromUndefinedOr(sources[Math.floor(random() * sources.length)]))
    let bad = true
    if (random() >= 0.55) bad = false
    if (random() < 0.3) state = decodeState(encodeState(state))
    let seen = observeOne(state, picked, "good")
    if (bad) seen = observeOne(state, picked, "bad")
    state = seen.state
    for (const notice of seen.notices) {
      notices += 1
      expect(notice).toEqual(picked)
      expect(noticeText(notice)).not.toContain(picked.key)
    }
    const key = sourceKey(picked)
    if (bad) {
      const prior = Option.getOrElse(Option.fromUndefinedOr(streak.get(key)), () => 0)
      const next = prior + 1
      streak.set(key, next)
      if (next === 2) expected += 1
    } else {
      streak.set(key, 0)
    }
  }
  return { notices, expected }
}

describe("one notice per expiry, on the second consecutive bad read", () => {
  test("a single bad read pages nobody; the second pages once, naming only the label kind and the sign-in step", () => {
    const s = source({ kind: "alpha", label: "Alpha label", signIn: "sign-in alpha" }, "cred/user@example.com/secret-token")
    const first = observeOne(EMPTY, s, "bad")
    expect(first.notices).toEqual([])
    const second = observeOne(first.state, s, "bad")
    expect(second.notices).toEqual([s])
    const text = noticeText(s)
    expect(text).toContain("Alpha label")
    expect(text).toContain("sign-in alpha")
    expect(text).not.toContain("user@example.com")
    expect(text).not.toContain("secret-token")
    expect(text).not.toContain("cred/")
    expect(text).not.toMatch(/@|token=/)
  })

  test("while it stays bad no second notice comes; a good read clears the mark and a later expiry pages again", () => {
    const s = source(spec("beta"), "managed-profile")
    const a = observeOne(EMPTY, s, "bad").state
    const b = observeOne(a, s, "bad")
    expect(b.notices).toEqual([s])
    const c = observeOne(b.state, s, "bad")
    expect(c.notices).toEqual([])
    const d = observeOne(c.state, s, "good")
    expect(d.notices).toEqual([])
    const e = observeOne(d.state, s, "bad")
    expect(e.notices).toEqual([])
    const f = observeOne(e.state, s, "bad")
    expect(f.notices).toEqual([s])
  })

  test("the mark and the streak survive a restart through their encoded state", () => {
    const s = source(spec("gamma"), "pool/cred-1")
    const one = observeOne(EMPTY, s, "bad")
    const restarted = decodeState(encodeState(one.state))
    const two = observeOne(restarted, s, "bad")
    expect(two.notices).toEqual([s])
    const again = decodeState(encodeState(two.state))
    expect(observeOne(again, s, "bad").notices).toEqual([])
    const cleared = observeOne(again, s, "good")
    const afterRestart = decodeState(encodeState(cleared.state))
    expect(observeOne(observeOne(afterRestart, s, "bad").state, s, "bad").notices).toEqual([s])
  })

  test("a corrupted saved state starts empty rather than throwing", () => {
    expect(decodeStored(Option.none())).toEqual(EMPTY)
    expect(decodeState({ sources: "nonsense" })).toEqual(EMPTY)
    expect(decodeState({ sources: { x: { fails: 1, paged: "yes" } } })).toEqual(EMPTY)
  })

  test("snapshot reads clear any tracked source absent from the bad set and page on the second bad snapshot", () => {
    const s = source(spec("delta"), "cred-1")
    const one = observeSnapshot(EMPTY, [s])
    expect(one.notices).toEqual([])
    const two = observeSnapshot(one.state, [s])
    expect(two.notices).toEqual([s])
    const still = observeSnapshot(two.state, [s])
    expect(still.notices).toEqual([])
    const good = observeSnapshot(still.state, [])
    expect(good.notices).toEqual([])
    const again = observeSnapshot(good.state, [s])
    expect(again.notices).toEqual([])
    expect(observeSnapshot(again.state, [s]).notices).toEqual([s])
  })

  test("property: over read sequences and restarts, notices equal the good-to-bad(x2) transitions", () => {
    for (let seed = 1; seed <= 120; seed++) {
      const outcome = replay(seed)
      expect({ seed, notices: outcome.notices, expected: outcome.expected }).toEqual({ seed, notices: outcome.expected, expected: outcome.expected })
    }
  })
})

describe("generic source identity and snapshot laws", () => {
  test("sourceKey distinguishes the same key under different kinds", () => {
    const left = source(spec("alpha"), "same")
    const right = source(spec("beta"), "same")
    expect(sourceKey(left)).not.toBe(sourceKey(right))
  })

  test("encoding and decoding preserves every source mark", () => {
    const one = observeOne(EMPTY, source(spec("alpha"), "a"), "bad").state
    const two = observeOne(one, source(spec("beta"), "b"), "bad").state
    expect(decodeState(encodeState(two))).toEqual(two)
  })

  test("a good read on an untracked source leaves the state untouched", () => {
    const state = observeOne(EMPTY, source(spec("alpha"), "a"), "bad").state
    const seen = observeOne(state, source(spec("beta"), "b"), "good")
    expect(seen.state).toBe(state)
    expect(seen.notices).toEqual([])
  })

  test("snapshot reads name a duplicate bad source once and page on the second bad snapshot", () => {
    const s = source(spec("alpha"), "a")
    const one = observeSnapshot(EMPTY, [s, s])
    expect(one.notices).toEqual([])
    const two = observeSnapshot(one.state, [s, s])
    expect(two.notices).toEqual([s])
    const still = observeSnapshot(two.state, [s, s])
    expect(still.notices).toEqual([])
  })

  test("each source pages independently; fixing one clears only its mark", () => {
    const alpha = source(spec("alpha"), "a")
    const beta = source(spec("beta"), "b")
    const first = observeSnapshot(EMPTY, [alpha, beta])
    const second = observeSnapshot(first.state, [alpha, beta])
    expect(second.notices).toEqual([alpha, beta])
    expect(observeSnapshot(second.state, [beta]).notices).toEqual([])
    expect(observeSnapshot(EMPTY, [alpha, beta]).notices).toEqual([])
    const afterOne = observeSnapshot(EMPTY, [alpha, beta]).state
    expect(observeSnapshot(afterOne, [alpha]).notices).toEqual([alpha])
  })
  test("more than two consecutive bad reads keep one mark capped at two and never notice twice", () => {
    const s = source(spec("alpha"), "a")
    const one = observeOne(EMPTY, s, "bad").state
    const two = observeOne(one, s, "bad")
    const three = observeOne(two.state, s, "bad")
    const four = observeOne(three.state, s, "bad")
    expect(two.notices).toEqual([s])
    expect(three.notices).toEqual([])
    expect(four.notices).toEqual([])
    expect(four.state.sources[sourceKey(s)]).toEqual({ fails: 2, paged: true })
  })

  test("an empty snapshot clears every tracked source", () => {
    const alpha = source(spec("alpha"), "a")
    const beta = source(spec("beta"), "b")
    const both = observeSnapshot(EMPTY, [alpha, beta])
    expect(observeSnapshot(both.state, [])).toEqual({ state: EMPTY, notices: [] })
  })
});

describe("the notice is a wakes' notify-mode alarm, never a wake", () => {
  test("the ask is mode notify, due now, with only the notice text as its note", () => {
    const ask = wakeNotifyAsk("ses_1", "A sign-in needs a sign-in again")
    expect(ask).toEqual({ sessionID: "ses_1", wake: { mode: "notify", afterSeconds: 0, note: "A sign-in needs a sign-in again" } })
    expect(ask.wake.mode).toBe("notify")
  })


})
