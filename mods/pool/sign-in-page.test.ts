// A source whose sign-in expires or cannot be read pages the owner once after
// two consecutive bad reads, keeps one mark per expiry across restarts, and
// pages again after a good read.
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  EMPTY,
  type PageHost,
  type PageState,
  type SignInSourceSpec,
  type SourceIdentity,
  decodeState,
  encodeState,
  noticeText,
  observeOne,
  observeSnapshot,
  pageOnce,
  source,
  sourceKey,
  wakeNotifyAsk,
} from "./sign-in-page.ts"

const spec = (kind: string): SignInSourceSpec => ({ kind, label: `${kind} label`, signIn: `sign-in ${kind}` })

const seedRandom = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 2 ** 32
  }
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
    const restarted = decodeState(JSON.parse(JSON.stringify(encodeState(one.state))))
    const two = observeOne(restarted, s, "bad")
    expect(two.notices).toEqual([s])
    const again = decodeState(JSON.parse(JSON.stringify(encodeState(two.state))))
    expect(observeOne(again, s, "bad").notices).toEqual([])
    const cleared = observeOne(again, s, "good")
    const afterRestart = decodeState(JSON.parse(JSON.stringify(encodeState(cleared.state))))
    expect(observeOne(observeOne(afterRestart, s, "bad").state, s, "bad").notices).toEqual([s])
  })

  test("a corrupted saved state starts empty rather than throwing", () => {
    expect(decodeState(undefined)).toEqual(EMPTY)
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
      const random = seedRandom(seed)
      const sources = ["alpha", "beta", "gamma", "delta"].map((kind) => source(spec(kind), `account-${kind}@example.com`))
      let state: PageState = EMPTY
      let notices = 0
      let expected = 0
      const streak = new Map<string, number>()
      for (let step = 0; step < 50; step++) {
        const picked = sources[Math.floor(random() * sources.length)]!
        const bad = random() < 0.55
        if (random() < 0.3) state = decodeState(JSON.parse(JSON.stringify(encodeState(state))))
        const seen = observeOne(state, picked, bad ? "bad" : "good")
        state = seen.state
        for (const notice of seen.notices) {
          notices += 1
          expect(notice).toEqual(picked)
          expect(noticeText(notice)).not.toContain(picked.key)
        }
        const key = sourceKey(picked)
        if (!bad) streak.set(key, 0)
        else {
          const next = (streak.get(key) ?? 0) + 1
          streak.set(key, next)
          if (next === 2) expected += 1
        }
      }
      expect({ seed, notices, expected }).toEqual({ seed, notices: expected, expected })
    }
  })
})

describe("the notice is a wakes' notify-mode alarm, never a wake", () => {
  test("the ask is mode notify, due now, with only the notice text as its note", () => {
    const ask = wakeNotifyAsk("ses_1", "A sign-in needs a sign-in again")
    expect(ask).toEqual({ sessionID: "ses_1", wake: { mode: "notify", afterSeconds: 0, note: "A sign-in needs a sign-in again" } })
    expect(ask.wake.mode).toBe("notify")
  })

  test("pageOnce sends one notice per transition through the host sink, across a restarting store", async () => {
    let state = EMPTY
    const texts: Array<string> = []
    const host: PageHost = {
      read: Effect.sync(() => state),
      write: (next) =>
        Effect.sync(() => {
          state = decodeState(JSON.parse(JSON.stringify(encodeState(next))))
        }),
      notify: (text) =>
        Effect.sync(() => {
          texts.push(text)
          return true
        }),
    }
    const s = source(spec("go"), "pool/cred-a")
    const send = (bad: ReadonlyArray<SourceIdentity>) => Effect.runPromise(pageOnce(host, bad))
    expect(await send([s])).toEqual([])
    expect(await send([s])).toEqual([s])
    expect(await send([s])).toEqual([])
    expect(await send([])).toEqual([])
    expect(await send([s])).toEqual([])
    expect(await send([s])).toEqual([s])
    expect(texts).toEqual([noticeText(s), noticeText(s)])
    expect(texts.every((text) => !text.includes("cred-a"))).toBe(true)
  })
})
