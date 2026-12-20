// A source whose sign-in expires or cannot be read pages the owner once after
// two consecutive bad reads, keeps one mark per expiry across restarts, and
// pages again after a good read; every source kind names itself safely and
// says how to sign in again.
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { it } from "effect-bun-test"
import {
  EMPTY,
  SOURCE_SPECS,
  type PageHost,
  type PageState,
  type SignInSourceKind,
  type SourceIdentity,
  antigravityBad,
  decodeState,
  encodeState,
  goBad,
  googlePlanBad,
  noticeText,
  observeOne,
  observeSnapshot,
  pageOnce,
  source,
  sourceKey,
  storeBad,
  wakeNotifyAsk,
} from "./sign-in-page.ts"

const KINDS: ReadonlyArray<SignInSourceKind> = ["anthropic-store", "go", "antigravity", "google-plan"]

const seedRandom = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 2 ** 32
  }
}

describe("one notice per expiry, on the second consecutive bad read", () => {
  test("a single bad read pages nobody; the second pages once, naming only the label kind and the sign-in step", () => {
    const s = source("anthropic-store", "cred/user@example.com/secret-token")
    const first = observeOne(EMPTY, s, "bad")
    expect(first.notices).toEqual([])
    const second = observeOne(first.state, s, "bad")
    expect(second.notices).toEqual([s])
    const text = noticeText(s)
    expect(text).toContain(SOURCE_SPECS["anthropic-store"].label)
    expect(text).toContain(SOURCE_SPECS["anthropic-store"].signIn)
    expect(text).not.toContain("user@example.com")
    expect(text).not.toContain("secret-token")
    expect(text).not.toContain("cred/")
    expect(text).not.toMatch(/@|token=/)
  })

  test("while it stays bad no second notice comes; a good read clears the mark and a later expiry pages again", () => {
    const s = source("antigravity", "managed-profile")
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
    const s = source("go", "opencode-go/cred-1")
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
    const s = source("google-plan", "google-ai-plan/cred-1")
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
      const sources = KINDS.map((kind) => source(kind, `account-${kind}@example.com`))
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

describe("every source kind the pool reads a sign-in for", () => {
  const table: ReadonlyArray<{
    readonly kind: SignInSourceKind
    readonly signIn: string
    readonly secret: string
    readonly bad: () => ReadonlyArray<SourceIdentity>
    readonly good: () => ReadonlyArray<SourceIdentity>
  }> = [
    {
      kind: "anthropic-store",
      signIn: "bun cmd/pool/signin.ts",
      secret: "cred-store-secret@example.com",
      bad: () => storeBad("anthropic", [{ credentialID: "cred-store-secret@example.com" }]),
      good: () => storeBad("anthropic", []),
    },
    {
      kind: "go",
      signIn: "opencode auth login",
      secret: "cred-go-secret-123",
      bad: () => goBad("opencode-go", [{ credentialID: "cred-go-secret-123", hold: { kind: "signin" } }]),
      good: () => goBad("opencode-go", [{ credentialID: "cred-go-secret-123", hold: { kind: "rate-limit" } }]),
    },
    {
      kind: "antigravity",
      signIn: "bun cmd/pool/antigravity/read.ts --profile-env",
      secret: "profile-secret-path",
      bad: () => antigravityBad({ readableSignIn: false }),
      good: () => antigravityBad({ readableSignIn: true }),
    },
    {
      kind: "google-plan",
      signIn: "/connect",
      secret: "cred-google-secret-456",
      bad: () => googlePlanBad([{ type: "credential", id: "cred-google-secret-456", status: { status: "needs_auth" } }]),
      good: () => googlePlanBad([{ type: "credential", id: "cred-google-secret-456" }]),
    },
  ]
  for (const row of table)
    test(`${row.kind}: bad reads name the label kind and exact sign-in step, nothing secret; good reads name nobody`, () => {
      expect(row.good()).toEqual([])
      const found = row.bad()
      expect(found.length).toBe(1)
      const s = found[0]!
      expect(s.kind).toBe(row.kind)
      expect(SOURCE_SPECS[row.kind].signIn).toBe(row.signIn)
      expect(SOURCE_SPECS[row.kind].label.length).toBeGreaterThan(0)
      const text = noticeText(s)
      expect(text).toContain(SOURCE_SPECS[row.kind].label)
      expect(text).toContain(row.signIn)
      expect(text).not.toContain(row.secret)
      expect(text).not.toContain(s.key)
    })

  test("Antigravity's expired and unreadable reasons page; an ordinary failed request does not", () => {
    for (const tag of ["SignInExpired", "NoSignIn", "NotReadableHere", "KeychainRefused", "NotHeld", "NotSignedIn"])
      expect(antigravityBad({ readableSignIn: true, failure: { why: { _tag: tag } } }).length).toBe(1)
    for (const tag of ["NotRead", "RequestFailed", "NoQuota", "HostRefused", "StateUnreadable"])
      expect(antigravityBad({ readableSignIn: true, failure: { why: { _tag: tag } } })).toEqual([])
    expect(antigravityBad(undefined)).toEqual([])
  })

  test("a Google plan route with no connection status is good; each needs_auth connection is one source", () => {
    expect(googlePlanBad([])).toEqual([])
    expect(
      googlePlanBad([
        { type: "credential", id: "a", status: { status: "needs_auth" } },
        { type: "credential", id: "b", status: { status: "needs_auth" } },
      ]),
    ).toEqual([source("google-plan", "credential/a"), source("google-plan", "credential/b")])
  })
})

describe("the notice is a wakes' notify-mode alarm, never a wake", () => {
  test("the ask is mode notify, due now, with only the notice text as its note", () => {
    const ask = wakeNotifyAsk("ses_1", "Antigravity sign-in needs a sign-in again")
    expect(ask).toEqual({ sessionID: "ses_1", wake: { mode: "notify", afterSeconds: 0, note: "Antigravity sign-in needs a sign-in again" } })
    expect(ask.wake.mode).toBe("notify")
  })

  it.effect("pageOnce sends one notice per transition through the host sink, across a restarting store", () =>
    Effect.gen(function* () {
      let state = EMPTY
      const texts: Array<string> = []
      const host: PageHost = {
        read: Effect.sync(() => state),
        write: (next) => Effect.sync(() => {
          state = decodeState(JSON.parse(JSON.stringify(encodeState(next))))
        }),
        notify: (text) =>
          Effect.sync(() => {
            texts.push(text)
            return true
          }),
      }
      const s = source("go", "opencode-go/cred-a")
      expect(yield* pageOnce(host, [s])).toEqual([])
      expect(yield* pageOnce(host, [s])).toEqual([s])
      expect(yield* pageOnce(host, [s])).toEqual([])
      expect(yield* pageOnce(host, [])).toEqual([])
      expect(yield* pageOnce(host, [s])).toEqual([])
      expect(yield* pageOnce(host, [s])).toEqual([s])
      expect(texts).toEqual([noticeText(s), noticeText(s)])
      expect(texts.every((text) => !text.includes("cred-a"))).toBe(true)
    }),
  )
})
